package llm

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	sdk "github.com/pkieltyka/go-llm"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"google.golang.org/protobuf/proto"
)

func jsonObject(raw string) bool {
	return strings.HasPrefix(strings.TrimSpace(raw), "{") && json.Valid([]byte(raw))
}

func applyTools(req *sdk.Request, added []*pb.ToolDefinition, removed []string) bool {
	req.Tools = slices.DeleteFunc(req.Tools, func(tool sdk.Tool) bool {
		return slices.Contains(removed, tool.Name)
	})
	for _, def := range added {
		if def.GetName() == "" || !jsonObject(def.ParametersJson) {
			return false
		}
		tool := sdk.Tool{
			Name: def.Name, Description: def.Description,
			InputSchema: json.RawMessage(def.ParametersJson),
		}
		index := slices.IndexFunc(req.Tools, func(t sdk.Tool) bool { return t.Name == tool.Name })
		if index < 0 {
			req.Tools = append(req.Tools, tool)
		} else {
			req.Tools[index] = tool
		}
	}
	return true
}

func appendAssistant(req *sdk.Request, blocks []*pb.ContentBlock) bool {
	var parts []sdk.Part
	for _, block := range blocks {
		if text := block.GetText(); text != nil {
			if text.Text != "" {
				parts = append(parts, sdk.Text(text.Text))
			}
			continue
		}
		call := block.GetToolCall()
		if call.GetId() == "" || call.Name == "" || !jsonObject(call.GetArgumentsJson()) {
			return false
		}
		if signature := call.GetThoughtSignature(); signature != "" {
			signatures, _ := req.ProviderOptions.(geminiSignatures)
			if signatures == nil {
				signatures = make(geminiSignatures)
				req.ProviderOptions = signatures
			}
			signatures[call.Id] = signature
		}
		parts = append(parts, sdk.ToolCall(call.Id, call.Name, []byte(call.GetArgumentsJson())))
	}
	if len(parts) == 0 {
		return false
	}
	req.Messages = append(req.Messages, sdk.AssistantParts(parts...))
	return true
}

func appendResult(req *sdk.Request, result *pb.ToolResultMessage) bool {
	text, ok := plain(result.Content)
	if !ok || result.ToolCallId == "" || result.ToolName == "" {
		return false
	}
	part := sdk.ToolResult(result.ToolCallId, text)
	part.Name, part.IsError = result.ToolName, result.IsError
	// Parallel calls are answered in a single tool turn.
	last := len(req.Messages) - 1
	if last < 0 || req.Messages[last].Role != sdk.RoleTool {
		req.Messages = append(req.Messages, sdk.Message{Role: sdk.RoleTool})
		last++
	}
	req.Messages[last].Parts = append(req.Messages[last].Parts, part)
	return true
}

// A provider can correct provisional IDs. Only publish complete calls with final IDs.
func emitToolCalls(calls []sdk.ToolCallPart, signatures geminiSignatures,
	blocks []*pb.ContentBlock, emit func(*pb.GenerateEvent) bool) ([]*pb.ContentBlock, error) {
	seen := make(map[string]bool)
	for _, call := range calls {
		args := string(call.Args)
		if call.ID == "" || seen[call.ID] || call.Name == "" || !jsonObject(args) {
			return nil, errors.New("invalid tool call")
		}
		seen[call.ID] = true
		index := uint32(len(blocks))
		callBlock := func(args *string) *pb.ContentBlock {
			tool := &pb.ToolCallContent{Id: call.ID, Name: call.Name, ArgumentsJson: args}
			if signature := signatures[call.ID]; signature != "" {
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
