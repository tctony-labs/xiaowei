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

type Method struct {
	Registration *pb.RouteRegistration
	Handle       Handler
}

type Requirement struct {
	Route         *pb.Route
	OptionsSchema string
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
	socket     net.Conn
	generation string
	prefix     string
	local      map[string]*localMethod
	remote     map[string]*pb.RouteRegistration
	ctx        context.Context
	stop       context.CancelFunc
	mu         sync.Mutex
	pending    map[string]chan *pb.Result
	inbound    map[string]bool
	sequence   uint64
	writes     chan *pb.Frame
	once       sync.Once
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
		if method.Handle == nil || method.Registration == nil {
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
		if entry == nil || !compatible(entry.Route, want.Route) ||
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
		inbound:    make(map[string]bool),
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
		switch body := frame.Body.(type) {
		case *pb.Frame_Result:
			result := body.Result
			if result.GetError() == nil {
				_, data := result.Outcome.(*pb.Result_Data)
				if !data || len(result.GetData()) > maxPayload {
					return
				}
			}
			p.mu.Lock()
			reply := p.pending[frame.Id]
			delete(p.pending, frame.Id)
			p.mu.Unlock()
			if reply != nil {
				reply <- result
			}
		case *pb.Frame_Invoke:
			p.mu.Lock()
			if p.inbound[frame.Id] {
				p.mu.Unlock()
				return
			}
			if len(p.inbound) >= 256 {
				p.mu.Unlock()
				p.reply(frame.Id, outcome(nil, &Error{"CONCURRENCY_FULL", "connection busy"}))
				continue
			}
			p.inbound[frame.Id] = true
			p.mu.Unlock()
			go p.dispatch(frame.Id, body.Invoke)
		default:
			return
		}
	}
}

func (p *Peer) dispatch(id string, call *pb.Call) {
	result := p.execute(call)
	p.mu.Lock()
	delete(p.inbound, id)
	p.mu.Unlock()
	p.reply(id, result)
}

func (p *Peer) reply(id string, result *pb.Result) {
	p.send(&pb.Frame{Id: id, Body: &pb.Frame_Result{Result: result}})
}

func (p *Peer) execute(call *pb.Call) *pb.Result {
	method := p.local[call.GetRoute().GetName()]
	if method == nil {
		return outcome(nil, &Error{"UNKNOWN_ROUTE", "route not registered"})
	}
	entry := method.Registration
	if err := checkCall(entry, call); err != nil {
		return outcome(nil, err)
	}
	if method.active.Add(1) > entry.MaxConcurrency {
		method.active.Add(^uint64(0))
		return outcome(nil, &Error{"CONCURRENCY_FULL", "method is busy"})
	}
	ctx, cancel := context.WithTimeout(p.ctx, time.Duration(entry.TimeoutMs)*time.Millisecond)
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
	return result.GetData(), nil
}

// Invoke waits for one response. Cancelling ctx only stops this local wait.
func (p *Peer) Invoke(ctx context.Context, call *pb.Call) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	entry := p.remote[call.GetRoute().GetName()]
	if err := checkCall(entry, call); err != nil {
		return nil, err
	}
	if p.ctx.Err() != nil {
		return nil, &Error{"OWNER_UNAVAILABLE", "connection closed"}
	}

	reply := make(chan *pb.Result, 1)
	p.mu.Lock()
	if len(p.pending) >= 256 {
		p.mu.Unlock()
		return nil, &Error{"CONCURRENCY_FULL", "connection busy"}
	}
	p.sequence++
	id := p.prefix + strconv.FormatUint(p.sequence, 10)
	p.pending[id] = reply
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
	}()

	p.send(&pb.Frame{Id: id, Body: &pb.Frame_Invoke{Invoke: proto.CloneOf(call)}})
	timeout := time.NewTimer(time.Duration(entry.TimeoutMs)*time.Millisecond + time.Second)
	defer timeout.Stop()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-p.Done():
		return nil, &Error{"OWNER_UNAVAILABLE", "connection closed"}
	case <-timeout.C:
		return nil, &Error{"TIMEOUT", "call timed out"}
	case result := <-reply:
		return unpack(result)
	}
}
