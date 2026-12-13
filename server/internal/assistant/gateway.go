// Package assistant owns the Go side of the private Agent connection.
package assistant

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"os"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
	"google.golang.org/protobuf/proto"
)

type Server struct {
	listener *net.UnixListener
	model    llm.Model
	mcp      gw.Method
	cancel   context.CancelFunc
	done     chan struct{}
	mu       sync.Mutex
	active   *connection
}

type connection struct {
	create    *pb.Route
	start     *pb.Route
	interrupt *pb.Route
	subscribe *pb.Route

	peer    *gw.Peer
	models  *llm.Service
	mu      sync.Mutex
	owners  map[string]string
	primary map[string]primarySession
}

// The Agent keeps the shared volume mounted if Go exits without closing its listener.
func listenSocket(path string) (*net.UnixListener, error) {
	listener, err := gw.Listen(path)
	if !errors.Is(err, syscall.EADDRINUSE) {
		return listener, err
	}
	info, statErr := os.Lstat(path)
	if statErr != nil || info.Mode()&os.ModeSocket == 0 {
		return nil, err
	}
	probe, dialErr := net.DialTimeout("unix", path, time.Second)
	if dialErr == nil {
		probe.Close()
		return nil, err
	}
	if !errors.Is(dialErr, syscall.ECONNREFUSED) {
		return nil, err
	}
	if removeErr := os.Remove(path); removeErr != nil {
		return nil, removeErr
	}
	slog.Warn("Removed stale Agent socket", "path", path)
	return gw.Listen(path)
}

func Listen(path string, model llm.Model, servers ...config.MCPServer) (*Server, error) {
	listener, err := listenSocket(path)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &Server{
		listener: listener, cancel: cancel, done: make(chan struct{}),
		model: model, mcp: mcpMethod(servers),
	}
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
		methods := agent.File_xiaowei_agent_proto.Services().ByName("Agent").Methods()
		c := &connection{
			create:    gw.RouteFor(methods.ByName("CreateSession")),
			start:     gw.RouteFor(methods.ByName("StartRun")),
			interrupt: gw.RouteFor(methods.ByName("InterruptRun")),
			subscribe: gw.RouteFor(methods.ByName("SubscribeSession")),
			models:    llm.New(s.model),
			owners:    make(map[string]string),
			primary:   make(map[string]primarySession),
		}
		handshake, cancel := context.WithTimeout(ctx, 5*time.Second)
		peer, err := gw.Accept(handshake, socket, gw.Services{
			Exports: append(c.models.Methods(), s.mcp),
			Required: []gw.Requirement{
				{Route: c.create},
				{Route: c.subscribe, Kind: pb.MethodKind_METHOD_KIND_SERVER_STREAMING},
				{Route: c.start},
				{Route: c.interrupt},
			},
		})
		cancel()
		if err != nil {
			slog.Warn("Agent handshake rejected", "error", err)
			continue
		}
		c.peer = peer
		s.mu.Lock()
		s.active = c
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

func (c *connection) invoke(
	ctx context.Context, route *pb.Route, ref []byte, in, out proto.Message,
) error {
	data, err := proto.Marshal(in)
	if err != nil {
		return err
	}
	result, err := c.peer.Invoke(ctx, &pb.Call{Route: route, Payload: data, ContextRef: ref})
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
	return s.createSession(ctx, c, account, requestID)
}

func (s *Server) createSession(
	ctx context.Context, c *connection, account, requestID string,
) (*agent.AgentSession, error) {
	if account == "" {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "account required"}
	}
	var result agent.CreateSessionResponse
	err := c.invoke(ctx, c.create, nil, &agent.CreateSessionRequest{
		ClientRequestId: requestID,
		Config:          &agent.AgentModelConfig{ModelRef: s.model.Info.ModelRef},
	}, &result)
	if err != nil {
		return nil, err
	}
	session := result.Session
	if session.GetSessionId() == "" || session.GetConfig().GetModelRef() != s.model.Info.ModelRef ||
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

// The creation key survives concurrent opens and lost acknowledgements on this connection.
type primarySession struct {
	requestID string
	sessionID string
}

// Observe opens the authenticated account's single conversation. Callers cannot select a session.
func (s *Server) Observe(ctx context.Context, account string) (*Events, error) {
	if account == "" {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "account required"}
	}
	c := s.current()
	if c == nil {
		return nil, unavailable()
	}
	c.mu.Lock()
	main, ok := c.primary[account]
	if !ok {
		id, err := uuid.NewV7()
		if err != nil {
			c.mu.Unlock()
			return nil, err
		}
		main.requestID = id.String()
		c.primary[account] = main
	}
	c.mu.Unlock()

	if main.sessionID == "" {
		session, err := s.createSession(ctx, c, account, main.requestID)
		if err != nil {
			return nil, err
		}
		main.sessionID = session.SessionId
		c.mu.Lock()
		c.primary[account] = main
		c.mu.Unlock()
	}
	return c.observe(ctx, ctx, main.sessionID)
}
