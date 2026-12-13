package assistant

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	model "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	other       = "01912345-1234-7890-8012-345678901235"
	first       = "01912345-1234-7890-8012-345678901236"
	second      = "01912345-1234-7890-8012-345678901237"
	completed   = agent.AgentRunStatus_AGENT_RUN_STATUS_COMPLETED
	interrupted = agent.AgentRunStatus_AGENT_RUN_STATUS_INTERRUPTED
)

func chat(t *testing.T) (*Server, context.Context) {
	t.Helper()
	path := socketPath(t)
	startAgent(t, path)
	server := online(t, path)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	return server, ctx
}

func watch(t *testing.T, ctx context.Context, s *Server, user, id string) *Events {
	t.Helper()
	events, err := s.Subscribe(ctx, user, id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(events.Cancel)
	if events.Snapshot.SessionId != id {
		t.Fatal("missing initial session")
	}
	return events
}

func finish(t *testing.T, ctx context.Context, stream *Events, run string,
	status agent.AgentRunStatus) string {
	t.Helper()
	var text strings.Builder
	for {
		event, err := stream.Next(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if delta := event.GetAgentMessageDelta(); delta != nil && delta.RunId == run {
			text.WriteString(delta.Delta)
		}
		if got := event.GetRunCompleted().GetRun(); got.GetRunId() == run {
			if got.Status != status {
				t.Fatalf("run status %v, error %q", got.Status, got.GetError())
			}
			return text.String()
		}
	}
}

func TestConversation(t *testing.T) {
	s, ctx := chat(t)
	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	id := session.SessionId
	events := watch(t, ctx, s, "alice", id)
	run, err := s.Start(ctx, "alice", id, first, "写一张寄自杭州的明信片")
	if err != nil {
		t.Fatal(err)
	}
	text := finish(t, ctx, events, run.RunId, completed)
	if !strings.Contains(text, "杭州") {
		t.Fatal("missing first reply", text)
	}
	repeat, err := s.Start(ctx, "alice", id, first, "写一张寄自杭州的明信片")
	if err != nil || run.RunId != repeat.RunId {
		t.Fatal("retried input generated twice", err)
	}
	_, err = s.Start(ctx, "alice", id, first, "different")
	requireCode(t, err, "CONFLICT")
	follow, err := s.Start(ctx, "alice", id, second, "再短一点")
	if err != nil {
		t.Fatal(err)
	}
	reply := finish(t, ctx, events, follow.RunId, completed)
	if !strings.Contains(reply, "杭州") || len(reply) >= len(text) {
		t.Fatalf("missing previous answer: %q", reply)
	}
	snapshot := watch(t, ctx, s, "alice", id).Snapshot
	if len(snapshot.Runs) != 2 {
		t.Fatal("unexpected replay")
	}
}

type pending struct {
	grant   llm.Grant
	done    <-chan struct{}
	release chan struct{}
}

func blocked(t *testing.T) (*Server, context.Context, <-chan pending) {
	t.Helper()
	path := socketPath(t)
	startAgent(t, path)
	calls := make(chan pending, 4)
	fixture := llm.TestModel()
	generate := fixture.Generate
	fixture.Generate = func(
		ctx context.Context, g llm.Grant, r *model.GenerateRequest,
	) (gw.Source, error) {
		source, err := generate(ctx, g, r)
		if err != nil {
			return nil, err
		}
		release := make(chan struct{})
		calls <- pending{g, ctx.Done(), release}
		return func(ctx context.Context) ([]byte, error) {
			select {
			case <-release:
				return source(ctx)
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}, nil
	}
	s := onlineWithModel(t, path, fixture)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	return s, ctx, calls
}

func checkCall(t *testing.T, ctx context.Context, calls <-chan pending,
	account, id, input string) pending {
	t.Helper()
	select {
	case p := <-calls:
		if p.grant.Account != account || p.grant.SessionID != id ||
			p.grant.InputID != input || p.grant.ModelRef != llm.DefaultModelRef {
			t.Fatal("generation received the wrong grant")
		}
		return p
	case <-ctx.Done():
		t.Fatal("model was not called")
		return pending{}
	}
}

func TestConcurrentRuns(t *testing.T) {
	s, ctx, calls := blocked(t)
	alice, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	bob, err := s.Create(ctx, "bob", other)
	if err != nil {
		t.Fatal(err)
	}
	id := alice.SessionId
	view := watch(t, ctx, s, "alice", id)
	request, cancel := context.WithCancel(ctx)
	a, err := s.Start(request, "alice", id, first, "alice text")
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	waiting := checkCall(t, ctx, calls, "alice", id, first)
	view.Cancel()
	view = watch(t, ctx, s, "alice", id)
	if len(view.Snapshot.Runs) != 1 ||
		view.Snapshot.Runs[0].Status != agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS {
		t.Fatal("cancelling observation stopped the run")
	}
	_, err = s.Subscribe(ctx, "bob", id)
	requireCode(t, err, "UNAUTHORIZED")
	_, err = s.Interrupt(ctx, "bob", id, a.RunId)
	requireCode(t, err, "UNAUTHORIZED")
	_, err = s.Start(ctx, "bob", id, second, "blocked")
	requireCode(t, err, "UNAUTHORIZED")
	_, err = s.Start(ctx, "alice", id, second, "busy")
	requireCode(t, err, "CONFLICT")
	retried, err := s.Start(ctx, "alice", id, first, "alice text")
	if err != nil || retried.RunId != a.RunId {
		t.Fatal("did not reuse active run", err)
	}

	bview := watch(t, ctx, s, "bob", bob.SessionId)
	b, err := s.Start(ctx, "bob", bob.SessionId, first, "bob text")
	if err != nil {
		t.Fatal(err)
	}
	running := checkCall(t, ctx, calls, "bob", bob.SessionId, first)
	select {
	case <-waiting.done:
		t.Fatal("the first model stream was cancelled early")
	default:
	}
	result, err := s.Interrupt(ctx, "alice", id, a.RunId)
	if err != nil || !result.Found || !result.CancellationRequested {
		t.Fatal("interrupt failed", err)
	}
	finish(t, ctx, view, a.RunId, interrupted)
	select {
	case <-waiting.done:
	case <-ctx.Done():
		t.Fatal("model stream was not cancelled")
	}
	close(running.release)
	if !strings.Contains(finish(t, ctx, bview, b.RunId, completed), "bob text") {
		t.Fatal("wrong reply to bob")
	}
	next, err := s.Start(ctx, "alice", id, second, "continue")
	if err != nil {
		t.Fatal(err)
	}
	close(checkCall(t, ctx, calls, "alice", id, second).release)
	finish(t, ctx, view, next.RunId, completed)
}

func TestDisconnectDuringRun(t *testing.T) {
	s, ctx, calls := blocked(t)
	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	id := session.SessionId
	events := watch(t, ctx, s, "alice", id)
	_, err = s.Start(ctx, "alice", id, first, "in flight")
	if err != nil {
		t.Fatal(err)
	}
	p := checkCall(t, ctx, calls, "alice", id, first)
	original := s.current()
	original.peer.Close()
	select {
	case <-p.done:
	case <-ctx.Done():
		t.Fatal("old generation is still running")
	}
	_, err = events.Next(ctx)
	requireCode(t, err, "OWNER_UNAVAILABLE")
	for s.current() == nil {
		if ctx.Err() != nil {
			t.Fatal("agent did not reconnect")
		}
		time.Sleep(time.Millisecond * 10)
	}
	_, err = s.Subscribe(ctx, "alice", id)
	requireCode(t, err, "UNAUTHORIZED")
	fresh, err := s.Create(ctx, "alice", creation)
	if err != nil || len(fresh.Runs) != 0 {
		t.Fatal("expected a fresh session", err)
	}
	live := watch(t, ctx, s, "alice", fresh.SessionId)
	run, err := s.Start(ctx, "alice", fresh.SessionId, second, "fresh input")
	if err != nil {
		t.Fatal(err)
	}
	close(checkCall(t, ctx, calls, "alice", fresh.SessionId, second).release)
	finish(t, ctx, live, run.RunId, completed)
}

func TestRunContextRequiredOnlyOnStart(t *testing.T) {
	s, ctx := chat(t)
	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	c := s.current()
	request := &agent.StartRunRequest{
		SessionId: session.SessionId, InputId: first,
		Input: []*agent.AgentUserInput{{Content: &agent.AgentUserInput_Text{Text: "hello"}}},
	}
	for _, ref := range [][]byte{nil, []byte("invalid")} {
		err := c.invoke(ctx, c.start, ref, request, &agent.StartRunResponse{})
		requireCode(t, err, "UNAUTHORIZED")
	}
	ref := make([]byte, 32)
	err = c.invoke(ctx, c.interrupt, ref,
		&agent.InterruptRunRequest{}, &agent.InterruptRunResponse{})
	requireCode(t, err, "UNAUTHORIZED")
	request.Config = &agent.AgentModelConfig{ModelRef: "override"}
	err = c.invoke(ctx, c.start, ref, request, &agent.StartRunResponse{})
	requireCode(t, err, "INVALID_ARGUMENT")
	if len(watch(t, ctx, s, "alice", session.SessionId).Snapshot.Runs) != 0 {
		t.Fatal("invalid input changed session")
	}
}

type startHandler func(
	ctx context.Context, ref []byte, req *agent.StartRunRequest,
) (*agent.StartRunResponse, error)

type subscribeHandler func(
	ctx context.Context, req *agent.SubscribeSessionRequest,
) (gw.Source, error)

type fakeHandlers struct {
	start     startHandler
	subscribe subscribeHandler
}

func connectFakeAgent(
	t *testing.T, handlers fakeHandlers,
) (*Server, *gw.Peer, *pb.Route, context.Context) {
	t.Helper()
	path := socketPath(t)
	s, err := Listen(path, llm.TestModel())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)

	agentMethods := agent.File_xiaowei_agent_proto.Services().ByName("Agent").Methods()
	llmMethods := model.File_xiaowei_llm_llm_proto.Services().ByName("Llm").Methods()
	generateRoute := gw.RouteFor(llmMethods.ByName("Generate"))
	getInfoRoute := gw.RouteFor(llmMethods.ByName("GetModelInfo"))

	reg := func(name protoreflect.Name) *pb.RouteRegistration {
		return &pb.RouteRegistration{
			Route:          gw.RouteFor(agentMethods.ByName(name)),
			Kind:           pb.MethodKind_METHOD_KIND_UNARY,
			MaxConcurrency: 16,
			TimeoutMs:      5000,
		}
	}
	subReg := &pb.RouteRegistration{
		Route:          gw.RouteFor(agentMethods.ByName("SubscribeSession")),
		Kind:           pb.MethodKind_METHOD_KIND_SERVER_STREAMING,
		MaxConcurrency: 16,
		TimeoutMs:      5000,
		StreamPolicy:   gw.DefaultStreamPolicy(),
	}

	peer, err := gw.Connect(ctx, path, gw.Services{
		Exports: []gw.Method{
			{
				Registration: reg("CreateSession"),
				Handle: func(_ context.Context, _ *gw.Peer, _ []byte, _ []byte) ([]byte, error) {
					return proto.Marshal(&agent.CreateSessionResponse{
						Session: &agent.AgentSession{
							SessionId:    "session-1",
							Config:       &agent.AgentModelConfig{ModelRef: llm.DefaultModelRef},
							ModelName:    "Test Text",
							ProviderName: "test",
						},
					})
				},
			},
			{
				Registration:     reg("StartRun"),
				AcceptContextRef: true,
				Handle: func(ctx context.Context, _ *gw.Peer, data, _ []byte) ([]byte, error) {
					var req agent.StartRunRequest
					if err := proto.Unmarshal(data, &req); err != nil {
						return nil, err
					}
					resp, err := handlers.start(ctx, gw.ContextRef(ctx), &req)
					if err != nil {
						return nil, err
					}
					return proto.Marshal(resp)
				},
			},
			{
				Registration: reg("InterruptRun"),
				Handle: func(_ context.Context, _ *gw.Peer, _ []byte, _ []byte) ([]byte, error) {
					return proto.Marshal(&agent.InterruptRunResponse{})
				},
			},
			{
				Registration: subReg,
				Open: func(ctx context.Context, _ *gw.Peer, data []byte) (gw.Source, error) {
					var req agent.SubscribeSessionRequest
					if err := proto.Unmarshal(data, &req); err != nil {
						return nil, err
					}
					return handlers.subscribe(ctx, &req)
				},
			},
		},
		Required: []gw.Requirement{
			{Route: getInfoRoute},
			{Route: generateRoute, Kind: pb.MethodKind_METHOD_KIND_SERVER_STREAMING},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(peer.Close)

	deadline := time.Now().Add(3 * time.Second)
	for s.current() == nil {
		if time.Now().After(deadline) {
			t.Fatal("fake agent did not connect")
		}
		time.Sleep(10 * time.Millisecond)
	}
	return s, peer, generateRoute, ctx
}

func openGenerate(
	ctx context.Context, peer *gw.Peer, route *pb.Route, ref []byte,
) error {
	payload, err := proto.Marshal(&model.GenerateRequest{
		ModelRef: llm.DefaultModelRef,
		Messages: []*model.ChatMessage{{
			Message: &model.ChatMessage_User{
				User: &model.UserMessage{
					Content: []*model.ContentBlock{{
						Content: &model.ContentBlock_Text{
							Text: &model.TextContent{Text: "hello"},
						},
					}},
				},
			},
		}},
	})
	if err != nil {
		return err
	}
	stream, err := peer.Open(ctx, &pb.Call{
		Route:      route,
		Payload:    payload,
		ContextRef: ref,
	})
	if err != nil {
		return err
	}
	stream.Cancel()
	return nil
}

func waitGrantRevoked(
	t *testing.T, ctx context.Context, peer *gw.Peer, route *pb.Route, ref []byte,
) {
	t.Helper()
	for {
		err := openGenerate(ctx, peer, route, ref)
		var failure *gw.Error
		if errors.As(err, &failure) && failure.Code == "UNAUTHORIZED" {
			return
		}
		if ctx.Err() != nil {
			t.Fatalf("grant was not revoked before deadline; last err=%v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func snapshotEvent(id string, runs ...*agent.AgentRun) ([]byte, error) {
	return proto.Marshal(&agent.AgentEvent{
		Payload: &agent.AgentEvent_SubscriptionReady{
			SubscriptionReady: &agent.SubscriptionReady{
				Session: &agent.AgentSession{SessionId: id, Runs: runs},
			},
		},
	})
}

func completedEvent(runID, inputID string) ([]byte, error) {
	return proto.Marshal(&agent.AgentEvent{
		Payload: &agent.AgentEvent_RunCompleted{
			RunCompleted: &agent.RunCompleted{
				Run: &agent.AgentRun{
					RunId:   runID,
					InputId: inputID,
					Status:  completed,
				},
			},
		},
	})
}

func TestStartCancellationAfterSubmissionKeepsGrant(t *testing.T) {
	startReceived := make(chan []byte, 1)
	releaseStart := make(chan struct{})
	watching := make(chan struct{})
	completeRun := make(chan struct{})

	s, peer, generateRoute, ctx := connectFakeAgent(t, fakeHandlers{
		start: func(
			_ context.Context, ref []byte, req *agent.StartRunRequest,
		) (*agent.StartRunResponse, error) {
			copied := append([]byte(nil), ref...)
			startReceived <- copied
			<-releaseStart
			return &agent.StartRunResponse{
				Run: &agent.AgentRun{
					RunId:   "run-1",
					InputId: req.InputId,
					Status:  agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS,
				},
			}, nil
		},
		subscribe: func(
			_ context.Context, req *agent.SubscribeSessionRequest,
		) (gw.Source, error) {
			sentReady := false
			sentComplete := false
			return func(ctx context.Context) ([]byte, error) {
				if !sentReady {
					sentReady = true
					return snapshotEvent(req.SessionId)
				}
				if sentComplete {
					return nil, io.EOF
				}
				close(watching)
				select {
				case <-completeRun:
					sentComplete = true
					return completedEvent("run-1", first)
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}, nil
		},
	})

	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}

	callerCtx, cancelCaller := context.WithCancel(ctx)
	startErr := make(chan error, 1)
	go func() {
		_, err := s.Start(callerCtx, "alice", session.SessionId, first, "hello")
		startErr <- err
	}()

	var ref []byte
	select {
	case ref = <-startReceived:
	case <-ctx.Done():
		t.Fatal("StartRun did not reach peer")
	}

	cancelCaller()
	select {
	case err := <-startErr:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	case <-ctx.Done():
		t.Fatal("Start did not return after caller cancellation")
	}

	close(releaseStart)
	select {
	case <-watching:
	case <-ctx.Done():
		t.Fatal("background run observation did not start")
	}

	if err := openGenerate(ctx, peer, generateRoute, ref); err != nil {
		t.Fatalf("grant revoked after caller cancellation: %v", err)
	}

	close(completeRun)
	waitGrantRevoked(t, ctx, peer, generateRoute, ref)
}

func TestRunObservationResubscribesOnLag(t *testing.T) {
	t.Run("immediate recovery", func(t *testing.T) {
		testRunObservationLag(t, 0)
	})
	t.Run("first snapshot fails", func(t *testing.T) {
		testRunObservationLag(t, 1)
	})
	t.Run("retry limit", func(t *testing.T) {
		testRunObservationLag(t, 2)
	})
}

func testRunObservationLag(t *testing.T, failedResubscriptions int) {
	t.Helper()
	var mu sync.Mutex
	subCalls := 0
	var runRef []byte
	triggerLag := make(chan struct{})
	resubscribed := make(chan struct{})
	completeRun := make(chan struct{})

	s, peer, generateRoute, ctx := connectFakeAgent(t, fakeHandlers{
		start: func(
			_ context.Context, ref []byte, req *agent.StartRunRequest,
		) (*agent.StartRunResponse, error) {
			mu.Lock()
			runRef = append([]byte(nil), ref...)
			mu.Unlock()
			return &agent.StartRunResponse{
				Run: &agent.AgentRun{
					RunId:   "run-1",
					InputId: req.InputId,
					Status:  agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS,
				},
			}, nil
		},
		subscribe: func(
			_ context.Context, req *agent.SubscribeSessionRequest,
		) (gw.Source, error) {
			mu.Lock()
			subCalls++
			callNum := subCalls
			mu.Unlock()

			if callNum == 3 && failedResubscriptions == 2 {
				return nil, &gw.Error{Code: "RESOURCE_EXHAUSTED", Message: "stream limit"}
			}
			sentReady := false
			sentComplete := false
			return func(ctx context.Context) ([]byte, error) {
				if !sentReady {
					sentReady = true
					if callNum == 1 {
						return snapshotEvent(req.SessionId)
					}
					if callNum == 2 && failedResubscriptions > 0 {
						return nil, &gw.Error{
							Code:    "RESOURCE_EXHAUSTED",
							Message: "subscriber lagged before snapshot",
						}
					}
					close(resubscribed)
					return snapshotEvent(req.SessionId, &agent.AgentRun{
						RunId:   "run-1",
						InputId: first,
						Status:  agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS,
					})
				}
				if callNum == 1 {
					select {
					case <-triggerLag:
						return nil, &gw.Error{
							Code:    "RESOURCE_EXHAUSTED",
							Message: "subscriber lagged",
						}
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				if sentComplete {
					return nil, io.EOF
				}
				select {
				case <-completeRun:
					sentComplete = true
					return completedEvent("run-1", first)
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}, nil
		},
	})

	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Start(ctx, "alice", session.SessionId, first, "hello"); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	ref := runRef
	mu.Unlock()

	if err := openGenerate(ctx, peer, generateRoute, ref); err != nil {
		t.Fatalf("first generation failed: %v", err)
	}

	close(triggerLag)
	if failedResubscriptions == 2 {
		// The initial lag and both failed resubscriptions share one retry budget.
		waitGrantRevoked(t, ctx, peer, generateRoute, ref)
		mu.Lock()
		defer mu.Unlock()
		if subCalls != 3 {
			t.Fatalf("expected 3 subscription attempts, got %d", subCalls)
		}
		return
	}

	select {
	case <-resubscribed:
	case <-ctx.Done():
		t.Fatal("server did not resubscribe after stream lag")
	}

	if err := openGenerate(ctx, peer, generateRoute, ref); err != nil {
		t.Fatalf("grant revoked after transient lag: %v", err)
	}

	close(completeRun)
	waitGrantRevoked(t, ctx, peer, generateRoute, ref)
}

func TestConcurrentPrimaryConversation(t *testing.T) {
	s, ctx := chat(t)
	type result struct {
		stream *Events
		err    error
	}
	const clients = 6
	results := make(chan result, clients)
	for range clients {
		go func() {
			stream, err := s.Observe(ctx, "alice")
			results <- result{stream, err}
		}()
	}

	var id string
	for range clients {
		r := <-results
		if r.err != nil {
			t.Fatal(r.err)
		}
		r.stream.Cancel()
		if id != "" && r.stream.Snapshot.SessionId != id {
			t.Fatal("simultaneous opens created different conversations")
		}
		id = r.stream.Snapshot.SessionId
	}
	if _, err := s.Subscribe(ctx, "bob", id); err == nil {
		t.Fatal("another account observed the conversation")
	}
}
