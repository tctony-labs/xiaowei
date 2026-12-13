package assistant

import (
	"context"
	"strings"
	"testing"
	"time"

	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	model "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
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
	generate := func(
		ctx context.Context, g llm.Grant, r *model.GenerateRequest,
	) (gw.Source, error) {
		source, err := llm.TestModel(ctx, g, r)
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
	s := onlineWithModel(t, path, generate)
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
			p.grant.InputID != input || p.grant.ModelRef != llm.ModelRef {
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
