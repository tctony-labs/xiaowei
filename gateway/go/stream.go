package gateway

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/proto"
)

// Source is polled once per pull. io.EOF ends the stream. Empty bytes are a valid chunk.
type Source func(context.Context) ([]byte, error)

// StreamHandler owns its resources until the supplied context ends.
type StreamHandler func(context.Context, *Peer, []byte) (Source, error)

func DefaultStreamPolicy() *pb.StreamPolicy {
	return &pb.StreamPolicy{
		MaxChunkBytes:    1 << 20,
		QueueItems:       16,
		QueueBytes:       4 << 20,
		MaxOwnerStreams:  128,
		MaxCallerStreams: 32,
		OpenTimeoutMs:    10000,
		ProducerIdleMs:   60000,
		ConsumerIdleMs:   60000,
	}
}

func validPolicy(s *pb.StreamPolicy) bool {
	if s == nil || s.MaxChunkBytes == 0 || s.MaxChunkBytes > maxPayload ||
		s.QueueBytes == 0 || s.QueueBytes > 64<<20 {
		return false
	}
	for _, n := range []uint32{s.QueueItems, s.MaxOwnerStreams, s.MaxCallerStreams} {
		if n == 0 || n > 4096 {
			return false
		}
	}
	const limit = 1<<31 - 1
	for _, ms := range []uint32{s.OpenTimeoutMs, s.ProducerIdleMs, s.ConsumerIdleMs} {
		if ms == 0 || ms > limit {
			return false
		}
	}
	return s.TotalMs <= limit
}

func cancelled() *Error {
	return &Error{"CANCELLED", "operation cancelled"}
}

func timeout() *Error {
	return &Error{"TIMEOUT", "stream timed out"}
}

func duration(ms uint32) time.Duration {
	return time.Duration(ms) * time.Millisecond
}

// A connection represents one caller and one owner. There is no prefetch queue.
type producer struct {
	cancel context.CancelFunc
	pulls  chan string
	busy   bool
}

func (p *Peer) openProducer(id string, call *pb.Call) {
	method := p.local[call.GetRoute().GetName()]
	if method == nil {
		p.reply(id, outcome(nil, &Error{"UNKNOWN_ROUTE", "route not registered"}))
		return
	}
	if err := checkCall(method.Registration, call, streaming, method.AcceptContextRef); err != nil {
		p.reply(id, outcome(nil, err))
		return
	}
	policy := method.Registration.StreamPolicy
	p.mu.Lock()
	if p.activeStreams >= min(policy.MaxOwnerStreams, policy.MaxCallerStreams) {
		p.mu.Unlock()
		p.reply(id, outcome(nil, &Error{"RESOURCE_EXHAUSTED", "stream admission full"}))
		return
	}
	ctx, cancel := context.WithCancel(p.ctx)
	if len(call.ContextRef) != 0 {
		ctx = context.WithValue(ctx, referenceKey{}, call.ContextRef)
	}
	stream := &producer{cancel: cancel, pulls: make(chan string, 1), busy: true}
	p.streams[id] = stream
	p.activeStreams++
	p.mu.Unlock()
	go p.produce(ctx, id, stream, method, call.Payload)
}

func (p *Peer) pull(id, target string) {
	p.mu.Lock()
	stream := p.streams[target]
	if stream != nil && !stream.busy {
		stream.busy = true
		p.pulls[id] = true
		stream.pulls <- id
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()
	if stream == nil {
		p.reply(id, outcome(nil, &Error{"NOT_FOUND", "stream not found"}))
	} else {
		p.reply(id, outcome(nil, &Error{"CONFLICT", "one pending next per stream"}))
	}
}

func (p *Peer) produce(ctx context.Context, id string, s *producer, m *localMethod, data []byte) {
	policy := m.Registration.StreamPolicy
	pending := id
	var terminal *pb.Result
	result := make(chan *pb.Result, 1)
	running := true
	defer func() {
		s.cancel()
		p.mu.Lock()
		if p.streams[id] == s {
			delete(p.streams, id)
		}
		if !running {
			p.activeStreams--
		}
		p.mu.Unlock()
		if pending == "" {
			select {
			case pending = <-s.pulls:
			default:
				return
			}
		}
		p.reply(pending, terminal)
		if running {
			// A timed-out or cancelled handler owns its slot until it exits.
			<-result
			p.mu.Lock()
			p.activeStreams--
			p.mu.Unlock()
		}
	}()

	var source Source
	go func() {
		next, err := m.Open(ctx, p, data)
		if err != nil || next == nil {
			if err == nil {
				err = errors.New("missing source")
			}
			result <- outcome(nil, err)
			return
		}
		source = next
		result <- &pb.Result{Outcome: &pb.Result_Opened{Opened: policy}}
	}()

	deadline := time.NewTimer(duration(policy.OpenTimeoutMs))
	defer deadline.Stop()
	var total <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			terminal = outcome(nil, cancelled())
			return
		case <-total:
			terminal = outcome(nil, timeout())
			return
		case <-deadline.C:
			terminal = outcome(nil, timeout())
			return
		case response := <-result:
			running = false
			if ctx.Err() != nil {
				terminal = outcome(nil, cancelled())
				return
			}
			if response.GetError() != nil || response.GetDone() != nil {
				terminal = response
				return
			}
			if pending == id && policy.TotalMs > 0 {
				timer := time.NewTimer(duration(policy.TotalMs))
				defer timer.Stop()
				total = timer.C
			}
			p.mu.Lock()
			s.busy = false
			p.mu.Unlock()
			p.reply(pending, response)
			pending = ""
			deadline.Reset(duration(policy.ConsumerIdleMs))
		case pending = <-s.pulls:
			running = true
			deadline.Reset(duration(policy.ProducerIdleMs))
			go func() {
				bytes, err := source(ctx)
				if errors.Is(err, io.EOF) {
					result <- done()
					return
				}
				if len(bytes) > int(policy.MaxChunkBytes) {
					err = &Error{"RESOURCE_EXHAUSTED", "chunk too large"}
				}
				result <- outcome(bytes, err)
			}()
		}
	}
}

// Stream consumes one remote response stream. Call Cancel when leaving early.
type Stream struct {
	peer     *Peer
	id       string
	policy   *pb.StreamPolicy
	ctx      context.Context
	stop     context.CancelCauseFunc
	idle     *time.Timer
	mu       sync.Mutex
	busy     bool
	finished bool
}

func (p *Peer) cancelStream(id string) {
	p.send(&pb.Frame{Id: p.nextID(), Body: &pb.Frame_StreamCancel{StreamCancel: id}})
}

// Open uses ctx for the entire stream, including time spent between pulls.
func (p *Peer) Open(ctx context.Context, call *pb.Call) (*Stream, error) {
	entry := p.remote[call.GetRoute().GetName()]
	if err := checkCall(entry, call, streaming, true); err != nil {
		return nil, err
	}
	id := p.nextID()
	frame := &pb.Frame{Id: id, Body: &pb.Frame_StreamOpen{StreamOpen: proto.CloneOf(call)}}
	reply, err := p.request(ctx, frame, entry.StreamPolicy.OpenTimeoutMs)
	if err != nil {
		p.cancelStream(id)
		return nil, err
	}
	if failure := reply.GetError(); failure != nil {
		return nil, &Error{failure.Code, failure.Message}
	}
	if !proto.Equal(reply.GetOpened(), entry.StreamPolicy) {
		p.cancelStream(id)
		return nil, invalid("unexpected stream policy")
	}
	life, stop := context.WithCancelCause(ctx)
	policy := entry.StreamPolicy
	s := &Stream{
		peer: p, id: id, policy: policy, ctx: life, stop: stop,
		idle: time.NewTimer(duration(policy.ConsumerIdleMs)),
	}
	go func() {
		var total <-chan time.Time
		if policy.TotalMs > 0 {
			timer := time.NewTimer(duration(policy.TotalMs))
			defer timer.Stop()
			total = timer.C
		}
		select {
		case <-total:
			s.finish(timeout(), true)
		case <-s.idle.C:
			s.finish(timeout(), true)
		case <-life.Done():
			s.finish(context.Cause(life), true)
		case <-p.Done():
			s.finish(&Error{"OWNER_UNAVAILABLE", "connection closed"}, false)
		}
	}()
	return s, nil
}

func (s *Stream) finish(err error, notify bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished {
		return
	}
	s.finished = true
	s.idle.Stop()
	s.stop(err)
	if notify {
		s.peer.cancelStream(s.id)
	}
}

func (s *Stream) Cancel() {
	s.finish(cancelled(), true)
}

func (s *Stream) Next(ctx context.Context) ([]byte, error) {
	s.mu.Lock()
	if s.finished {
		s.mu.Unlock()
		return nil, context.Cause(s.ctx)
	}
	if s.busy {
		s.mu.Unlock()
		return nil, &Error{"CONFLICT", "one pending next per stream"}
	}
	s.busy = true
	s.idle.Stop()
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.busy = false
		if !s.finished {
			s.idle.Reset(duration(s.policy.ConsumerIdleMs))
		}
		s.mu.Unlock()
	}()

	if err := context.Cause(ctx); err != nil {
		s.finish(err, true)
		return nil, err
	}
	wait, stop := context.WithCancelCause(s.ctx)
	defer stop(nil)
	release := context.AfterFunc(ctx, func() { stop(context.Cause(ctx)) })
	defer release()
	frame := &pb.Frame{Id: s.peer.nextID(), Body: &pb.Frame_StreamNext{StreamNext: s.id}}
	reply, err := s.peer.request(wait, frame, s.policy.ProducerIdleMs)
	if err != nil {
		s.finish(err, true)
		return nil, err
	}
	if reply.GetDone() != nil {
		s.finish(io.EOF, false)
		return nil, io.EOF
	}
	data, err := unpack(reply)
	if len(data) > int(s.policy.MaxChunkBytes) {
		err = &Error{"RESOURCE_EXHAUSTED", "chunk too large"}
	}
	if err != nil {
		s.finish(err, true)
	}
	return data, err
}
