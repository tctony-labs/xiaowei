// Package assistant owns the Go side of the private Agent connection.
package assistant

import (
	"context"
	"log/slog"
	"net"
	"sync"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
	"google.golang.org/protobuf/proto"
)

var methods = agent.File_xiaowei_agent_proto.Services().ByName("Agent").Methods()
var create = gw.RouteFor(methods.ByName("CreateSession"))

type Server struct {
	listener *net.UnixListener
	cancel   context.CancelFunc
	done     chan struct{}
	mu       sync.Mutex
	active   *connection
}

type connection struct {
	peer   *gw.Peer
	mu     sync.Mutex
	owners map[string]string
}

func Listen(path string) (*Server, error) {
	listener, err := gw.Listen(path)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{listener: listener, cancel: cancel, done: make(chan struct{})}
	go s.accept(ctx)
	return s, nil
}

func (s *Server) Close() {
	s.cancel()
	s.listener.Close()
	<-s.done
}

func (s *Server) accept(ctx context.Context) {
	defer close(s.done)
	defer func() {
		if c := s.current(); c != nil {
			c.peer.Close()
		}
	}()
	for {
		socket, err := s.listener.AcceptUnix()
		if err != nil {
			if ctx.Err() == nil {
				slog.Error("Agent listener stopped", "error", err)
			}
			return
		}
		if s.current() != nil {
			socket.Close()
			continue
		}
		handshake, cancel := context.WithTimeout(ctx, 5*time.Second)
		peer, err := gw.Accept(handshake, socket, gw.Services{
			Exports:  llm.Methods(),
			Required: []gw.Requirement{{Route: create}},
		})
		cancel()
		if err != nil {
			slog.Warn("Agent handshake rejected", "error", err)
			continue
		}
		s.mu.Lock()
		s.active = &connection{peer: peer, owners: make(map[string]string)}
		s.mu.Unlock()
		slog.Info("Agent connected")
		go func() {
			<-peer.Done()
			s.mu.Lock()
			if s.active != nil && s.active.peer == peer {
				s.active = nil
			}
			s.mu.Unlock()
			slog.Info("Agent disconnected")
		}()
	}
}

func (s *Server) current() *connection {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active != nil {
		select {
		case <-s.active.peer.Done():
			s.active = nil
		default:
		}
	}
	return s.active
}

func unavailable() error {
	return &gw.Error{Code: "OWNER_UNAVAILABLE", Message: "agent offline"}
}

func (c *connection) invoke(ctx context.Context, route *pb.Route, in, out proto.Message) error {
	data, err := proto.Marshal(in)
	if err != nil {
		return err
	}
	result, err := c.peer.Invoke(ctx, &pb.Call{Route: route, Payload: data})
	if err != nil {
		return err
	}
	return proto.Unmarshal(result, out)
}

// Create uses a stable, server-issued UUIDv7. Account IDs come from the authenticated host.
func (s *Server) Create(
	ctx context.Context, account, requestID string,
) (*agent.AgentSession, error) {
	c := s.current()
	if c == nil {
		return nil, unavailable()
	}
	if account == "" {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "account required"}
	}
	var result agent.CreateSessionResponse
	err := c.invoke(ctx, create, &agent.CreateSessionRequest{
		ClientRequestId: requestID, Config: &agent.AgentModelConfig{ModelRef: llm.ModelRef},
	}, &result)
	if err != nil {
		return nil, err
	}
	session := result.Session
	if session.GetSessionId() == "" || session.GetConfig().GetModelRef() != llm.ModelRef ||
		session.ModelInfoWarning != nil || session.ModelName == "" {
		return nil, &gw.Error{Code: "HANDLER_ERROR", Message: "invalid agent session"}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if owner := c.owners[session.SessionId]; owner != "" && owner != account {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "session owner mismatch"}
	}
	c.owners[session.SessionId] = account
	return session, nil
}
