package gateway

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/proto"
)

// Handler receives the peer for nested calls. Only explicitly registered methods are exported.
type Handler func(context.Context, *Peer, []byte, []byte) ([]byte, error)

type referenceKey struct{}

// ContextRef returns opaque host data, never a verified identity.
func ContextRef(ctx context.Context) []byte {
	ref, _ := ctx.Value(referenceKey{}).([]byte)
	return ref
}

type Method struct {
	AcceptContextRef bool
	Registration     *pb.RouteRegistration
	Handle           Handler
	Open             StreamHandler
}

type Requirement struct {
	Route         *pb.Route
	OptionsSchema string
	Kind          pb.MethodKind
}

type Services struct {
	Exports  []Method
	Required []Requirement
}

type localMethod struct {
	Method
	active atomic.Uint64
}

type Peer struct {
	socket        net.Conn
	generation    string
	prefix        string
	local         map[string]*localMethod
	remote        map[string]*pb.RouteRegistration
	ctx           context.Context
	stop          context.CancelFunc
	mu            sync.Mutex
	pending       map[string]chan *pb.Result
	inbound       map[string]context.CancelFunc
	streams       map[string]*producer
	activeStreams uint32
	pulls         map[string]bool
	sequence      uint64
	writes        chan *pb.Frame
	once          sync.Once
}

func Listen(path string) (*net.UnixListener, error) {
	return net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
}

func Connect(ctx context.Context, path string, services Services) (*Peer, error) {
	socket, err := (&net.Dialer{}).DialContext(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	return attach(ctx, socket, false, services)
}

// Accept takes ownership of an accepted socket, leaving the listener independent.
func Accept(ctx context.Context, socket *net.UnixConn, services Services) (*Peer, error) {
	return attach(ctx, socket, true, services)
}

func attach(ctx context.Context, socket net.Conn, listener bool, services Services) (*Peer, error) {
	success := false
	defer func() {
		if !success {
			socket.Close()
		}
	}()
	stop := context.AfterFunc(ctx, func() { socket.Close() })
	defer stop()

	manifest := &pb.Manifest{}
	local := make(map[string]*localMethod)
	for _, method := range services.Exports {
		kind := method.Registration.GetKind()
		if method.Registration == nil || (method.Handle != nil) != (kind == unary) ||
			(method.Open != nil) != (kind == streaming) {
			return nil, invalid("missing handler or registration")
		}
		method.Registration = proto.CloneOf(method.Registration)
		manifest.Routes = append(manifest.Routes, method.Registration)
		local[method.Registration.GetRoute().GetName()] = &localMethod{Method: method}
	}
	if _, err := validate(manifest); err != nil {
		return nil, err
	}

	generation := ""
	prefix := "d:"
	if listener {
		prefix = "l:"
		var id [16]byte
		rand.Read(id[:])
		generation = hex.EncodeToString(id[:])
		hello := &pb.Frame{
			Version: 1, Generation: generation, Body: &pb.Frame_Hello{Hello: manifest},
		}
		if err := writeFrame(socket, hello); err != nil {
			return nil, err
		}
	}

	frame, err := readFrame(socket)
	if err != nil {
		return nil, err
	}
	if frame.Id != "" || frame.Version != 1 || frame.Generation == "" ||
		(listener && generation != frame.Generation) {
		return nil, invalid("invalid handshake")
	}
	generation = frame.Generation
	exports := frame.GetHello()
	if listener {
		exports = frame.GetReady()
	}
	remote, err := validate(exports)
	if err != nil {
		return nil, err
	}
	for name := range remote {
		if local[name] != nil {
			return nil, invalid("duplicate route")
		}
	}
	for _, want := range services.Required {
		entry := remote[want.Route.GetName()]
		kind := want.Kind
		if kind == pb.MethodKind_METHOD_KIND_UNSPECIFIED {
			kind = unary
		}
		if entry == nil || entry.Kind != kind || !compatible(entry.Route, want.Route) ||
			entry.GetOptionsSchema() != want.OptionsSchema {
			return nil, invalid("missing or incompatible method")
		}
	}

	if !listener {
		ready := &pb.Frame{
			Version: 1, Generation: generation, Body: &pb.Frame_Ready{Ready: manifest},
		}
		if err := writeFrame(socket, ready); err != nil {
			return nil, err
		}
	}
	if !stop() {
		return nil, ctx.Err()
	}

	lifetime, cancel := context.WithCancel(context.Background())
	p := &Peer{
		socket:     socket,
		generation: generation,
		prefix:     prefix,
		local:      local,
		remote:     remote,
		ctx:        lifetime,
		stop:       cancel,
		writes:     make(chan *pb.Frame, 256),
		pending:    make(map[string]chan *pb.Result),
		inbound:    make(map[string]context.CancelFunc),
		streams:    make(map[string]*producer),
		pulls:      make(map[string]bool),
	}
	success = true
	go p.read()
	go p.write()
	return p, nil
}

func (p *Peer) Done() <-chan struct{} {
	return p.ctx.Done()
}

func (p *Peer) Close() {
	p.once.Do(func() {
		p.stop()
		p.socket.Close()
	})
}

func (p *Peer) write() {
	defer p.Close()
	for {
		select {
		case <-p.Done():
			return
		case frame := <-p.writes:
			if writeFrame(p.socket, frame) != nil {
				return
			}
		}
	}
}

func (p *Peer) send(frame *pb.Frame) {
	frame.Version = 1
	frame.Generation = p.generation
	select {
	case p.writes <- frame:
	default:
		// Dropping a result would strand the caller.
		p.Close()
	}
}

func (p *Peer) read() {
	defer p.Close()
	for {
		frame, err := readFrame(p.socket)
		if err != nil || frame.Version != 1 || frame.Generation != p.generation || frame.Id == "" {
			return
		}
		if frame.GetResult() == nil {
			p.mu.Lock()
			duplicate := p.inbound[frame.Id] != nil || p.streams[frame.Id] != nil ||
				p.pulls[frame.Id]
			p.mu.Unlock()
			if duplicate {
				return
			}
		}
		switch body := frame.Body.(type) {
		case *pb.Frame_Result:
			result := body.Result
			if result.Outcome == nil || len(result.GetData()) > maxPayload {
				return
			}
			p.mu.Lock()
			reply := p.pending[frame.Id]
			delete(p.pending, frame.Id)
			p.mu.Unlock()
			if reply != nil {
				reply <- result
			}
		case *pb.Frame_InvokeCancel:
			p.mu.Lock()
			cancel := p.inbound[body.InvokeCancel]
			p.mu.Unlock()
			if cancel != nil {
				cancel()
			}
			p.reply(frame.Id, ack())
		case *pb.Frame_StreamOpen:
			p.openProducer(frame.Id, body.StreamOpen)
		case *pb.Frame_StreamNext:
			p.pull(frame.Id, body.StreamNext)
		case *pb.Frame_StreamCancel:
			p.mu.Lock()
			stream := p.streams[body.StreamCancel]
			delete(p.streams, body.StreamCancel)
			p.mu.Unlock()
			if stream != nil {
				stream.cancel()
			}
			p.reply(frame.Id, ack())
		case *pb.Frame_Invoke:
			p.mu.Lock()
			if len(p.inbound) >= 256 {
				p.mu.Unlock()
				p.reply(frame.Id, outcome(nil, &Error{"CONCURRENCY_FULL", "connection busy"}))
				continue
			}
			ctx, cancel := context.WithCancel(p.ctx)
			p.inbound[frame.Id] = cancel
			p.mu.Unlock()
			go p.dispatch(ctx, frame.Id, body.Invoke)
		default:
			return
		}
	}
}

func (p *Peer) dispatch(ctx context.Context, id string, call *pb.Call) {
	result := p.execute(ctx, call)
	p.mu.Lock()
	if ctx.Err() != nil {
		result = outcome(nil, cancelled())
	}
	p.inbound[id]()
	delete(p.inbound, id)
	p.mu.Unlock()
	p.reply(id, result)
}

func (p *Peer) reply(id string, result *pb.Result) {
	p.mu.Lock()
	delete(p.pulls, id)
	p.mu.Unlock()
	p.send(&pb.Frame{Id: id, Body: &pb.Frame_Result{Result: result}})
}

func (p *Peer) execute(parent context.Context, call *pb.Call) *pb.Result {
	method := p.local[call.GetRoute().GetName()]
	if method == nil {
		return outcome(nil, &Error{"UNKNOWN_ROUTE", "route not registered"})
	}
	entry := method.Registration
	if err := checkCall(entry, call, unary, method.AcceptContextRef); err != nil {
		return outcome(nil, err)
	}
	if len(call.ContextRef) != 0 {
		parent = context.WithValue(parent, referenceKey{}, call.ContextRef)
	}
	if method.active.Add(1) > entry.MaxConcurrency {
		method.active.Add(^uint64(0))
		return outcome(nil, &Error{"CONCURRENCY_FULL", "method is busy"})
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(entry.TimeoutMs)*time.Millisecond)
	defer cancel()

	// A timed-out handler still occupies its slot until it actually returns.
	result := make(chan *pb.Result, 1)
	go func() {
		defer method.active.Add(^uint64(0))
		result <- outcome(method.Handle(ctx, p, call.Payload, call.ServiceOptions))
	}()
	select {
	case reply := <-result:
		return reply
	case <-ctx.Done():
		return outcome(nil, &Error{"TIMEOUT", "handler timed out"})
	}
}

func unpack(result *pb.Result) ([]byte, error) {
	if failure := result.GetError(); failure != nil {
		return nil, &Error{failure.Code, failure.Message}
	}
	if _, ok := result.Outcome.(*pb.Result_Data); !ok {
		return nil, invalid("expected data")
	}
	return result.GetData(), nil
}

func (p *Peer) nextID() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sequence++
	return p.prefix + strconv.FormatUint(p.sequence, 10)
}

func (p *Peer) request(ctx context.Context, frame *pb.Frame, ms uint32) (*pb.Result, error) {
	if p.ctx.Err() != nil {
		return nil, &Error{"OWNER_UNAVAILABLE", "connection closed"}
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	reply := make(chan *pb.Result, 1)
	p.mu.Lock()
	if len(p.pending) >= 256 {
		p.mu.Unlock()
		return nil, &Error{"CONCURRENCY_FULL", "connection busy"}
	}
	p.pending[frame.Id] = reply
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, frame.Id)
		p.mu.Unlock()
	}()

	p.send(frame)
	timeout := time.NewTimer(time.Duration(ms)*time.Millisecond + time.Second)
	defer timeout.Stop()
	select {
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	case <-p.Done():
		return nil, &Error{"OWNER_UNAVAILABLE", "connection closed"}
	case <-timeout.C:
		return nil, &Error{"TIMEOUT", "call timed out"}
	case result := <-reply:
		return result, nil
	}
}

// Invoke cancels the peer's handler when the caller stops waiting.
func (p *Peer) Invoke(ctx context.Context, call *pb.Call) ([]byte, error) {
	entry := p.remote[call.GetRoute().GetName()]
	if err := checkCall(entry, call, unary, true); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	id := p.nextID()
	frame := &pb.Frame{Id: id, Body: &pb.Frame_Invoke{Invoke: proto.CloneOf(call)}}
	result, err := p.request(ctx, frame, entry.TimeoutMs)
	if err != nil {
		p.send(&pb.Frame{Id: p.nextID(), Body: &pb.Frame_InvokeCancel{InvokeCancel: id}})
		return nil, err
	}
	return unpack(result)
}
