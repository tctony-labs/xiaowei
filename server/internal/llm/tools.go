package llm

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/sky-valley/pi/ai"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"google.golang.org/protobuf/proto"
)

func jsonObject(raw string) bool {
	return strings.HasPrefix(strings.TrimSpace(raw), "{") && json.Valid([]byte(raw))
}

func appendAssistant(req *ai.Context, msg *pb.AssistantMessage, info *pb.ModelInfo) bool {
	if msg == nil {
		return false
	}
	assistant := ai.AssistantMessage{Api: ai.Api(info.ProviderName), Provider: info.ProviderName,
		Model: info.Name, Timestamp: msg.TimestampMs, StopReason: ai.StopStop}
	for _, block := range msg.Content {
		if text := block.GetText(); text != nil {
			if text.Text != "" {
				assistant.Content = append(assistant.Content, ai.TextContent{Text: text.Text})
			}
			continue
		}
		call := block.GetToolCall()
		if call.GetId() == "" || call.Name == "" || !jsonObject(call.GetArgumentsJson()) {
			return false
		}
		var args map[string]any
		if json.Unmarshal([]byte(call.GetArgumentsJson()), &args) != nil {
			return false
		}
		assistant.Content = append(assistant.Content, ai.ToolCall{ID: call.Id, Name: call.Name,
			Arguments: args, ThoughtSignature: call.GetThoughtSignature()})
		assistant.StopReason = ai.StopToolUse
	}
	if len(assistant.Content) == 0 {
		return false
	}
	req.Messages = append(req.Messages, assistant)
	return true
}

func appendResult(req *ai.Context, result *pb.ToolResultMessage) bool {
	text, ok := plain(result.GetContent())
	if !ok || result.ToolCallId == "" || result.ToolName == "" {
		return false
	}
	req.Messages = append(req.Messages, ai.ToolResultMessage{ToolCallID: result.ToolCallId,
		ToolName: result.ToolName, IsError: result.IsError, Timestamp: result.TimestampMs,
		Content: ai.ContentList{ai.TextContent{Text: text}}})
	return true
}

// A provider can correct provisional IDs. Only publish complete calls with final IDs.
func emitToolCalls(calls []ai.ToolCall,
	blocks []*pb.ContentBlock, emit func(*pb.GenerateEvent) bool) ([]*pb.ContentBlock, error) {
	seen := make(map[string]bool)
	for _, call := range calls {
		raw, err := json.Marshal(call.OrderedArguments())
		args := string(raw)
		if err != nil || call.ID == "" || seen[call.ID] || call.Name == "" || !jsonObject(args) {
			return nil, errors.New("invalid tool call")
		}
		seen[call.ID] = true
		index := uint32(len(blocks))
		callBlock := func(args *string) *pb.ContentBlock {
			tool := &pb.ToolCallContent{Id: call.ID, Name: call.Name, ArgumentsJson: args}
			if signature := call.ThoughtSignature; signature != "" {
				tool.ThoughtSignature = proto.String(signature)
			}
			return &pb.ContentBlock{Content: &pb.ContentBlock_ToolCall{ToolCall: tool}}
		}
		final := callBlock(&args)
		if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockStarted{
			BlockStarted: &pb.ContentBlockEvent{ContentIndex: index, Block: callBlock(nil)},
		}}) || !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockDelta{
			BlockDelta: &pb.ContentDelta{ContentIndex: index, Kind: "toolcall", Delta: args},
		}}) || !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockFinished{
			BlockFinished: &pb.ContentBlockEvent{ContentIndex: index, Block: final},
		}}) {
			return nil, errors.New("tool stream cancelled")
		}
		blocks = append(blocks, final)
	}
	return blocks, nil
}
