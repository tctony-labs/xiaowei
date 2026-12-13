package llm

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
)

// Use only synthetic definitions. Never dispatch a model-generated call.
func TestLiveToolChanges(t *testing.T) {
	file := os.Getenv("XIAOWEI_TEST_LLM_CONFIG")
	if file == "" {
		t.Skip("set XIAOWEI_TEST_LLM_CONFIG for the opt-in cache probe")
	}
	cfg, err := config.Load(file)
	if err != nil || cfg.LLM == nil {
		t.Fatal("invalid test model configuration")
	}
	model, err := NewModel(t.Context(), cfg.LLM)
	if err != nil {
		t.Fatal(err)
	}
	const rules = "Call only the requested function, once. If unavailable say UNAVAILABLE. "
	echo := toolDefinition("probe_echo", "Echo only when requested")
	initial := update(true, []*pb.ToolDefinition{echo})
	initial.GetSystemContext().Instructions = []*pb.SystemInstruction{
		{Name: "base", Content: rules + strings.Repeat("Stable synthetic context. ", 640)},
	}
	def := toolDefinition("probe_lookup", "Lookup a text.")
	def.ParametersJson = `{"type":"object","properties":{"text":{"type":"string"}},` +
		`"required":["text"],"additionalProperties":false}`
	added := update(false, []*pb.ToolDefinition{def})
	changed := toolDefinition("probe_echo", "Echo a number.")
	changed.ParametersJson = `{"type":"object","properties":{"count":{"type":"integer"}},` +
		`"required":["count"],"additionalProperties":false}`
	rule := update(false, nil)
	rule.GetSystemContext().Instructions = []*pb.SystemInstruction{
		{Name: "language", Content: "Be concise."},
	}
	replacement := update(false, []*pb.ToolDefinition{changed}, "probe_echo")
	req := &pb.GenerateRequest{
		Options: &pb.GenerationOptions{SessionId: proto.String("synthetic-session")},
	}
	for i, step := range []struct {
		change      *pb.ChatMessage
		input, name string
	}{
		{initial, "Reply READY, without tools.", ""},
		{added, "Call probe_lookup with text hello.", "probe_lookup"},
		{update(false, nil, "probe_lookup"), "Call probe_lookup if available, else say UNAVAILABLE.", ""},
		{rule, "Reply OK, without tools.", ""},
		{nil, "Reply OK again, without tools.", ""},
		{replacement, "Call probe_echo with count 7.", "probe_echo"},
	} {
		if step.change != nil {
			req.Messages = append(req.Messages, step.change)
		}
		req.Messages = append(req.Messages, question(step.input))
		answer := generateTest(t, model, req)
		t.Logf("step=%d cached=%d write=%d", i+1, answer.Usage.CacheRead, answer.Usage.CacheWrite)
		msg := &pb.ChatMessage_Assistant{Assistant: answer}
		req.Messages = append(req.Messages, &pb.ChatMessage{Message: msg})
		count := 0
		for _, block := range answer.Content {
			call := block.GetToolCall()
			if call == nil {
				continue
			}
			count++
			if call.Name != step.name {
				t.Fatalf("unexpected tool at step %d", i+1)
			}
			if i == 5 {
				var args struct{ Count int }
				if json.Unmarshal([]byte(call.GetArgumentsJson()), &args) != nil || args.Count != 7 {
					t.Fatal("stale tool declaration")
				}
			}
			req.Messages = append(req.Messages, &pb.ChatMessage{Message: &pb.ChatMessage_ToolResult{
				ToolResult: &pb.ToolResultMessage{ToolCallId: call.Id, ToolName: call.Name,
					Content: []*pb.ContentBlock{textBlock("OK")}},
			}})
		}
		if step.name != "" && count != 1 {
			t.Fatalf("missing tool at step %d", i+1)
		}
	}
}
