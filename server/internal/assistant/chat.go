package assistant

import (
	"context"
	"log/slog"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
	"google.golang.org/protobuf/proto"
)

func (s *Server) owned(account, id string) (*connection, error) {
	c := s.current()
	if c == nil {
		return nil, unavailable()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if account == "" || c.owners[id] != account {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "session owner mismatch"}
	}
	return c, nil
}

type Events struct {
	Snapshot *agent.AgentSession
	stream   *gw.Stream
}

func (e *Events) Cancel() {
	e.stream.Cancel()
}

func (e *Events) Next(ctx context.Context) (*agent.AgentEvent, error) {
	data, err := e.stream.Next(ctx)
	if err != nil {
		return nil, err
	}
	var event agent.AgentEvent
	if err := proto.Unmarshal(data, &event); err != nil {
		e.Cancel()
		return nil, err
	}
	return &event, nil
}

func (s *Server) Subscribe(ctx context.Context, account, id string) (*Events, error) {
	c, err := s.owned(account, id)
	if err != nil {
		return nil, err
	}
	return c.observe(ctx, ctx, id)
}

func (c *connection) observe(lifetime, opening context.Context, id string) (*Events, error) {
	data, err := proto.Marshal(&agent.SubscribeSessionRequest{SessionId: id})
	if err != nil {
		return nil, err
	}
	stream, err := c.peer.Open(lifetime, &pb.Call{Route: c.subscribe, Payload: data})
	if err != nil {
		return nil, err
	}
	events := &Events{stream: stream}
	first, err := events.Next(opening)
	if err != nil {
		events.Cancel()
		return nil, err
	}
	events.Snapshot = first.GetSubscriptionReady().GetSession()
	if events.Snapshot.GetSessionId() != id {
		events.Cancel()
		return nil, &gw.Error{Code: "HANDLER_ERROR", Message: "missing session snapshot"}
	}
	return events, nil
}

func (s *Server) Start(
	ctx context.Context, account, id, inputID, text string,
) (*agent.AgentRun, error) {
	c, err := s.owned(account, id)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, context.Cause(ctx)
	}

	// Subscribe before submitting so even a very short run has a terminal event.
	// Caller cancellation after submission must not revoke an accepted run's model access.
	life := context.Background()
	events, err := c.observe(life, ctx, id)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		events.Cancel()
		return nil, context.Cause(ctx)
	}

	ref, revoke := c.models.Authorize(llm.Grant{
		Account: account, SessionID: id, InputID: inputID, ModelRef: s.model.Info.ModelRef,
	})
	request := &agent.StartRunRequest{
		SessionId: id, InputId: inputID,
		Input: []*agent.AgentUserInput{{Content: &agent.AgentUserInput_Text{Text: text}}},
	}

	type startResult struct {
		run *agent.AgentRun
		err error
	}
	done := make(chan startResult, 1)

	go func() {
		var response agent.StartRunResponse
		err := c.invoke(life, c.start, ref, request, &response)
		run := response.Run
		if err == nil && (run.GetRunId() == "" || run.GetInputId() != inputID) {
			err = &gw.Error{Code: "HANDLER_ERROR", Message: "invalid run acknowledgement"}
		}
		if err != nil {
			revoke()
			events.Cancel()
			done <- startResult{err: err}
			return
		}
		if !events.newRun(run) {
			revoke()
			events.Cancel()
			done <- startResult{run: run}
			return
		}
		done <- startResult{run: run}
		c.watchRun(life, events, id, run.RunId, revoke)
	}()

	select {
	case res := <-done:
		return res.run, res.err
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

func (c *connection) watchRun(
	life context.Context, events *Events, sessionID, runID string, revoke func(),
) {
	defer revoke()
	const maxEmptyFailures = 3
	emptyFailures := 0

	for {
		finished, progressed, err := c.observeRun(life, events, sessionID, runID)
		events = nil
		if finished {
			return
		}
		if c.closed() {
			return
		}
		if progressed {
			emptyFailures = 0
		} else {
			emptyFailures++
			if emptyFailures >= maxEmptyFailures {
				slog.Warn(
					"Agent run observation failed repeatedly; revoking model access",
					"session_id", sessionID,
					"run_id", runID,
					"error", err,
				)
				return
			}
			if emptyFailures > 1 {
				timer := time.NewTimer(time.Duration(emptyFailures-1) * 100 * time.Millisecond)
				select {
				case <-c.peer.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			}
		}

		slog.Warn(
			"Agent run observation ended before completion; resubscribing",
			"session_id", sessionID,
			"run_id", runID,
			"error", err,
		)
	}
}

func (c *connection) closed() bool {
	select {
	case <-c.peer.Done():
		return true
	default:
		return false
	}
}

// Only the first subscription predates StartRun. On retries the snapshot can
// already show completion, and a failed open or snapshot counts as no progress.
func (c *connection) observeRun(
	ctx context.Context, events *Events, sessionID, runID string,
) (finished, progressed bool, err error) {
	if events == nil {
		events, err = c.observe(ctx, ctx, sessionID)
		if err != nil {
			return false, false, err
		}
		if !runInProgress(events.Snapshot, runID) {
			events.Cancel()
			return true, false, nil
		}
	}
	defer events.Cancel()

	for {
		event, err := events.Next(ctx)
		if err != nil {
			return false, progressed, err
		}
		progressed = true
		if event.GetRunCompleted().GetRun().GetRunId() == runID {
			return true, progressed, nil
		}
	}
}

func runInProgress(session *agent.AgentSession, runID string) bool {
	for _, run := range session.GetRuns() {
		if run.GetRunId() == runID {
			return run.GetStatus() == agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS
		}
	}
	return false
}

// A retry gets a temporary reference. Only the original run needs to keep its grant.
func (e *Events) newRun(run *agent.AgentRun) bool {
	if run.Status != agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS {
		return false
	}
	for _, known := range e.Snapshot.Runs {
		if known.RunId == run.RunId {
			return false
		}
	}
	return true
}

func (s *Server) Interrupt(
	ctx context.Context, account, id, runID string,
) (*agent.InterruptRunResponse, error) {
	c, err := s.owned(account, id)
	if err != nil {
		return nil, err
	}
	var response agent.InterruptRunResponse
	err = c.invoke(ctx, c.interrupt, nil, &agent.InterruptRunRequest{
		SessionId: id, RunId: runID,
	}, &response)
	if err != nil {
		return nil, err
	}
	return &response, nil
}
