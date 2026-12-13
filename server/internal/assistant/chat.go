package assistant

import (
	"context"
	"log/slog"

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

	// Subscribe before submitting so even a very short run has a terminal event.
	// Caller cancellation after acceptance must not revoke the run's model access.
	life := context.Background()
	events, err := c.observe(life, ctx, id)
	if err != nil {
		return nil, err
	}
	ref, revoke := c.models.Authorize(llm.Grant{
		Account: account, SessionID: id, InputID: inputID, ModelRef: llm.ModelRef,
	})
	request := &agent.StartRunRequest{
		SessionId: id, InputId: inputID,
		Input: []*agent.AgentUserInput{{Content: &agent.AgentUserInput_Text{Text: text}}},
	}
	var response agent.StartRunResponse
	err = c.invoke(ctx, c.start, ref, request, &response)
	run := response.Run
	if err == nil && (run.GetRunId() == "" || run.GetInputId() != inputID) {
		err = &gw.Error{Code: "HANDLER_ERROR", Message: "invalid run acknowledgement"}
	}
	cleanup := func() {
		revoke()
		events.Cancel()
	}
	if err != nil {
		cleanup()
		return nil, err
	}
	if events.newRun(run) {
		go func(runID string) {
			defer cleanup()
			for {
				event, err := events.Next(life)
				if err != nil {
					slog.Warn("Agent run observation ended before completion", "error", err)
					return
				}
				if event.GetRunCompleted().GetRun().GetRunId() == runID {
					return
				}
			}
		}(run.RunId)
	} else {
		cleanup()
	}
	return run, nil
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
