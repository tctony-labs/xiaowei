package llm

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sky-valley/pi/ai"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
)

func toolDefinition(name, description string) *pb.ToolDefinition {
	return &pb.ToolDefinition{Name: name, Description: description,
		ParametersJson: `{"type":"object","properties":{},"additionalProperties":false}`}
}

func update(initial bool, add []*pb.ToolDefinition, remove ...string) *pb.ChatMessage {
	context := &pb.SystemContextUpdate{Baseline: initial, ToolsAdded: add, ToolsRemoved: remove}
	return &pb.ChatMessage{Message: &pb.ChatMessage_SystemContext{SystemContext: context}}
}

func question(text string) *pb.ChatMessage {
	return &pb.ChatMessage{Message: &pb.ChatMessage_User{User: &pb.UserMessage{
		Content: []*pb.ContentBlock{textBlock(text)}}}}
}

func TestToolUpdatesOnWire(t *testing.T) {
	for _, p := range protocols {
		t.Run(p.api, func(t *testing.T) {
			var bodies []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				bodies = append(bodies, string(raw))
				if p.api == config.Messages && len(bodies) > 1 &&
					!strings.Contains(strings.Join(r.Header.Values("Anthropic-Beta"), ","), "inline-tools") {
					t.Error("missing inline tools beta")
				}
				writeEvents(t, w, p.api, p.chunks)
			}))
			defer server.Close()
			cfg := config.LLM{API: p.api, BaseURL: server.URL + "/v1", APIKey: "fake", ModelID: "alias",
				ContextWindow: 32768, MaxTokens: 256}
			cfg.Compat.AllowedTools = proto.Bool(true)
			model, err := NewModel(t.Context(), &cfg)
			if err != nil {
				t.Fatal(err)
			}
			a, b := toolDefinition("A", "baseline-a"), toolDefinition("B", "baseline-b")
			req := &pb.GenerateRequest{
				Options: &pb.GenerationOptions{SessionId: proto.String("synthetic-session")},
			}
			for _, change := range []*pb.ChatMessage{
				update(true, []*pb.ToolDefinition{a, b}),
				update(false, []*pb.ToolDefinition{toolDefinition("C", "new-c")}),
				update(false, nil, "B"),
				update(false, []*pb.ToolDefinition{toolDefinition("C", "changed-c")}, "C"),
			} {
				req.Messages = append(req.Messages, change, question("query"))
				answer := generateTest(t, model, req)
				msg := &pb.ChatMessage_Assistant{Assistant: answer}
				req.Messages = append(req.Messages, &pb.ChatMessage{Message: msg})
			}
			if len(bodies) != 4 {
				t.Fatal("missing requests")
			}
			added, removed, replaced := bodies[1], bodies[2], bodies[3]
			if !strings.Contains(added, "new-c") || !strings.Contains(replaced, "changed-c") {
				t.Fatal("missing definition")
			}
			switch p.api {
			case config.Responses:
				var key string
				for _, raw := range bodies {
					var body struct {
						Key string `json:"prompt_cache_key"`
					}
					if json.Unmarshal([]byte(raw), &body) != nil || body.Key == "" ||
						body.Key == "synthetic-session" || key != "" && body.Key != key {
						t.Fatal("missing or unstable session cache key")
					}
					key = body.Key
				}
				if strings.Count(added, `"type":"additional_tools"`) != 2 ||
					!strings.Contains(removed, "allowed_tools") ||
					strings.Count(replaced, `"type":"additional_tools"`) != 3 {
					t.Fatal(replaced)
				}
			case config.Messages:
				if !strings.Contains(added, "tool_addition") || !strings.Contains(removed, "tool_removal") ||
					!strings.Contains(replaced, "tool_definition") || !strings.Contains(added, "cache_control") {
					t.Fatal(replaced)
				}
			case config.ChatCompletions:
				var before, after struct {
					Tools      json.RawMessage
					ToolChoice json.RawMessage `json:"tool_choice"`
				}
				json.Unmarshal([]byte(added), &before)
				json.Unmarshal([]byte(removed), &after)
				if string(before.Tools) != string(after.Tools) ||
					!strings.Contains(string(after.ToolChoice), "allowed_tools") ||
					strings.Contains(string(after.ToolChoice), `"B"`) {
					t.Fatal(removed)
				}
			case config.Gemini:
				if strings.Contains(removed, "baseline-b") {
					t.Fatal(removed)
				}
			}
		})
	}
}

func generateTest(t *testing.T, model Model, req *pb.GenerateRequest) *pb.AssistantMessage {
	t.Helper()
	stream, err := model.Generate(t.Context(), Grant{SessionID: "synthetic-session"}, req)
	if err != nil {
		t.Fatal(err)
	}
	for {
		data, err := stream(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var event pb.GenerateEvent
		if err = proto.Unmarshal(data, &event); err != nil {
			t.Fatal(err)
		}
		if event.GetFailed() != nil {
			t.Fatal("generation failed")
		}
		if event.GetFinished() != nil {
			return event.GetFinished().Message
		}
	}
}

func TestChatRemovalFallback(t *testing.T) {
	req := ai.Context{Messages: []ai.Message{
		ai.SystemMessage{ToolsAdded: []ai.Tool{{Name: "A"}, {Name: "B"}}},
		ai.NewUserText("one", 0), ai.SystemMessage{ToolsRemoved: []ai.ToolReference{{Name: "A"}}},
	}}
	opts := ai.SimpleStreamOptions{}
	prepareTranscript(config.LLM{API: config.ChatCompletions}, &ai.Model{}, &req, &opts)
	if opts.OnPayload != nil || len(ai.GetCurrentTools(req.Messages)) != 1 {
		t.Fatal("unexpected allowlist")
	}
}

func TestChatProviderCannotCallRemovedTool(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tools  []json.RawMessage
			Choice string `json:"tool_choice"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil ||
			len(body.Tools) != 1 || body.Choice != "none" {
			t.Error("expected retained definitions and no permitted tools")
		}
		writeEvents(t, w, config.ChatCompletions, toolEvents(config.ChatCompletions))
	}))
	defer server.Close()
	cfg := config.LLM{API: config.ChatCompletions, BaseURL: server.URL + "/v1", APIKey: "fake",
		ModelID: "alias", ContextWindow: 32768, MaxTokens: 256}
	cfg.Compat.AllowedTools = proto.Bool(true)
	model, err := NewModel(t.Context(), &cfg)
	if err != nil {
		t.Fatal(err)
	}
	req := &pb.GenerateRequest{Messages: []*pb.ChatMessage{
		update(true, []*pb.ToolDefinition{toolDefinition("WebFetch", "read")}),
		question("first"), update(false, nil, "WebFetch"), question("second"),
	}}
	stream, err := model.Generate(t.Context(), Grant{}, req)
	if err != nil {
		t.Fatal(err)
	}
	for {
		raw, err := stream(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var event pb.GenerateEvent
		if proto.Unmarshal(raw, &event) != nil || event.GetFinished() != nil ||
			event.GetBlockStarted().GetBlock().GetToolCall() != nil {
			t.Fatal("removed tool reached execution")
		}
		if event.GetFailed() != nil {
			return
		}
	}
}
