package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"strings"

	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/server"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/assistant"
	"github.com/tctony-labs/xiaowei/server/internal/httpapi/ws"
	"google.golang.org/protobuf/proto"
)

type assistantAPI struct {
	server *assistant.Server
}

// RegisterAssistant must run before constructing the HTTP handler and WebSocket manifest.
func (api *API) RegisterAssistant(server *assistant.Server) {
	a := assistantAPI{server: server}
	methods := pb.File_xiaowei_server_assistant_proto.Services().ByName("Assistant").Methods()
	// A conversation can stay idle between turns.
	policy := ws.DefaultStreamPolicy()
	policy.ProducerIdleMS = 2_147_483_647
	err := api.register([]apiRegistration{
		{method: methods.ByName("Observe"), stream: a.observe, policy: policy},
		{method: methods.ByName("Send"), handler: a.send},
		{method: methods.ByName("Stop"), handler: a.stop},
	})
	if err != nil {
		panic(err)
	}
}

func assistantFailure(err error) *apiError {
	var failure *gw.Error
	if errors.As(err, &failure) {
		switch failure.Code {
		case "INVALID_ARGUMENT":
			return &apiError{
				code: int32(pb.ErrorCode_ERROR_CODE_INVALID_ARGUMENT), msg: "请求参数无效",
			}
		case "UNAUTHORIZED", "NOT_FOUND":
			return &apiError{code: int32(pb.ErrorCode_ERROR_CODE_NOT_FOUND), msg: "对话不存在"}
		case "CONFLICT":
			return &apiError{
				code: int32(pb.AssistantErrorCode_ASSISTANT_ERROR_CODE_CONFLICT),
				msg:  "消息与当前对话状态冲突",
			}
		}
		slog.Warn("Assistant request failed", "code", failure.Code)
	} else if !errors.Is(err, context.Canceled) {
		slog.Warn("Assistant request failed", "error_type", "transport")
	}
	return &apiError{code: int32(pb.ErrorCode_ERROR_CODE_UNAVAILABLE), msg: "对话服务暂不可用"}
}

func (a assistantAPI) send(
	ctx context.Context, input proto.Message, call apiCall,
) (proto.Message, error) {
	req := input.(*pb.SendRequest)
	if req.SessionId == "" || req.InputId == "" || strings.TrimSpace(req.Text) == "" ||
		len(req.Text) > 64<<10 {
		return nil, &apiError{
			code: int32(pb.ErrorCode_ERROR_CODE_INVALID_ARGUMENT), msg: "消息无效",
		}
	}
	account := call.identity.User.PublicID
	run, err := a.server.Start(ctx, account, req.SessionId, req.InputId, req.Text)
	if err != nil {
		return nil, assistantFailure(err)
	}
	return &pb.SendResponse{
		Msg: "成功", Data: &pb.SendResult{RunId: run.RunId, InputId: run.InputId},
	}, nil
}

func (a assistantAPI) stop(
	ctx context.Context, input proto.Message, call apiCall,
) (proto.Message, error) {
	req := input.(*pb.StopRequest)
	if req.SessionId == "" || req.RunId == "" {
		return nil, &apiError{
			code: int32(pb.ErrorCode_ERROR_CODE_INVALID_ARGUMENT), msg: "缺少对话或轮次",
		}
	}
	result, err := a.server.Interrupt(ctx, call.identity.User.PublicID, req.SessionId, req.RunId)
	if err != nil {
		return nil, assistantFailure(err)
	}
	return &pb.StopResponse{Msg: "成功", Data: &pb.StopResult{
		Found: result.Found, CancellationRequested: result.CancellationRequested,
	}}, nil
}

func (a assistantAPI) observe(
	ctx context.Context, _ proto.Message, call apiCall,
) (ws.Source, error) {
	events, err := a.server.Observe(ctx, call.identity.User.PublicID)
	if err != nil {
		return &conversationStream{failure: assistantFailure(err)}, nil
	}
	id := events.Snapshot.SessionId
	return &conversationStream{events: events, sessionID: id}, nil
}

type conversationStream struct {
	events    *assistant.Events
	sessionID string
	failure   *apiError
}

func (s *conversationStream) Close() error {
	if s.events != nil {
		s.events.Cancel()
	}
	return nil
}

func (s *conversationStream) Next(ctx context.Context) ([]byte, bool, error) {
	if s.failure != nil {
		failure := s.failure
		s.failure = nil
		data, err := proto.Marshal(&pb.ObserveResponse{Code: failure.code, Msg: failure.msg})
		return data, false, err
	}
	if s.events == nil {
		return nil, true, nil
	}
	var update *pb.ConversationUpdate
	if s.events.Snapshot != nil {
		snapshot := &pb.ConversationSnapshot{}
		for _, run := range s.events.Snapshot.Runs {
			snapshot.Runs = append(snapshot.Runs, conversationRun(run))
		}
		update = &pb.ConversationUpdate{Update: &pb.ConversationUpdate_Snapshot{Snapshot: snapshot}}
		s.events.Snapshot = nil
	}
	for update == nil {
		event, err := s.events.Next(ctx)
		if err != nil {
			return nil, false, ws.Failure("OWNER_UNAVAILABLE", "对话已断开，请重新连接")
		}
		update = conversationUpdate(event)
	}
	update.SessionId = s.sessionID
	data, err := proto.Marshal(&pb.ObserveResponse{Msg: "成功", Data: update})
	return data, false, err
}

func conversationUpdate(event *agent.AgentEvent) *pb.ConversationUpdate {
	var item *pb.ConversationItem
	switch e := event.Payload.(type) {
	case *agent.AgentEvent_RunStarted:
		return &pb.ConversationUpdate{Update: &pb.ConversationUpdate_Run{
			Run: conversationRun(e.RunStarted.Run),
		}}
	case *agent.AgentEvent_RunCompleted:
		return &pb.ConversationUpdate{Update: &pb.ConversationUpdate_Run{
			Run: conversationRun(e.RunCompleted.Run),
		}}
	case *agent.AgentEvent_ItemStarted:
		item = conversationItem(e.ItemStarted.RunId, e.ItemStarted.Item)
	case *agent.AgentEvent_ItemCompleted:
		item = conversationItem(e.ItemCompleted.RunId, e.ItemCompleted.Item)
	case *agent.AgentEvent_AgentMessageDelta:
		delta := e.AgentMessageDelta
		return &pb.ConversationUpdate{Update: &pb.ConversationUpdate_Delta{
			Delta: &pb.ConversationDelta{
				RunId: delta.RunId, ItemId: delta.ItemId, Text: delta.Delta,
			},
		}}
	}
	if item == nil {
		return nil
	}
	return &pb.ConversationUpdate{Update: &pb.ConversationUpdate_Item{Item: item}}
}

func conversationRun(run *agent.AgentRun) *pb.ConversationRun {
	result := &pb.ConversationRun{RunId: run.RunId, InputId: run.InputId}
	switch run.Status {
	case agent.AgentRunStatus_AGENT_RUN_STATUS_IN_PROGRESS:
		result.Status = pb.ConversationStatus_CONVERSATION_STATUS_IN_PROGRESS
	case agent.AgentRunStatus_AGENT_RUN_STATUS_COMPLETED:
		result.Status = pb.ConversationStatus_CONVERSATION_STATUS_COMPLETED
	case agent.AgentRunStatus_AGENT_RUN_STATUS_FAILED:
		result.Status = pb.ConversationStatus_CONVERSATION_STATUS_FAILED
	case agent.AgentRunStatus_AGENT_RUN_STATUS_INTERRUPTED:
		result.Status = pb.ConversationStatus_CONVERSATION_STATUS_INTERRUPTED
	}
	for _, item := range run.Items {
		if visible := conversationItem(run.RunId, item); visible != nil {
			result.Items = append(result.Items, visible)
		}
	}
	return result
}

func conversationItem(runID string, item *agent.AgentItem) *pb.ConversationItem {
	result := &pb.ConversationItem{RunId: runID, ItemId: item.ItemId}
	switch content := item.Content.(type) {
	case *agent.AgentItem_UserMessage:
		var text strings.Builder
		for _, part := range content.UserMessage.Content {
			text.WriteString(part.GetText())
		}
		result.Content = &pb.ConversationItem_UserText{UserText: text.String()}
	case *agent.AgentItem_AgentMessage:
		result.Content = &pb.ConversationItem_AssistantText{
			AssistantText: content.AgentMessage.Text,
		}
	default:
		return nil
	}
	return result
}
