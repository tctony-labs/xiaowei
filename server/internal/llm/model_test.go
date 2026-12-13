package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
)

func TestMissingModelWarnsAtInitialization(t *testing.T) {
	var logs strings.Builder
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	model, err := NewModel(t.Context(), nil)
	if err != nil || model.Info.ProviderName != "test" {
		t.Fatal("expected the built-in test model", err)
	}
	for _, text := range []string{"level=WARN", "llm is not configured", "built-in fake model"} {
		if !strings.Contains(logs.String(), text) {
			t.Fatalf("missing startup warning %q in %s", text, logs.String())
		}
	}
}

type protocol struct {
	api, path, header, auth string
	chunks                  []string
}

var protocols = []protocol{
	{
		config.ChatCompletions, "/v1/chat/completions", "Authorization", "Bearer fixture-key",
		[]string{
			`{"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}`,
			`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
			`{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`,
			"[DONE]",
		},
	},
	{
		config.Responses, "/v1/responses", "Authorization", "Bearer fixture-key",
		[]string{
			`{"type":"response.output_text.delta","output_index":0,"delta":"ok"}`,
			`{"type":"response.completed","response":{"status":"completed",` +
				`"usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}`,
		},
	},
	{
		config.Messages, "/v1/messages", "X-Api-Key", "fixture-key",
		[]string{
			`{"type":"message_start","message":{"id":"m","usage":{"input_tokens":3}}}`,
			`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}`,
			`{"type":"content_block_stop","index":0}`,
			`{"type":"message_delta","delta":{"stop_reason":"end_turn"},` +
				`"usage":{"output_tokens":1}}`,
			`{"type":"message_stop"}`,
		},
	},
	{
		config.Gemini, "/v1beta/models/fixture:streamGenerateContent",
		"X-Goog-Api-Key", "fixture-key",
		[]string{
			`{"candidates":[{"content":{"parts":[{"thought":true,"text":"x"},{"text":"ok"}]}}]}`,
			`{"candidates":[{"finishReason":"STOP"}],"usageMetadata":` +
				`{"promptTokenCount":3,"candidatesTokenCount":1,"totalTokenCount":4}}`,
		},
	},
}

func TestProtocolStreams(t *testing.T) {
	for _, p := range protocols {
		t.Run(p.api, func(t *testing.T) {
			var calls atomic.Int32
			handler := func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "POST" || r.URL.Path != p.path || r.Header.Get(p.header) != p.auth {
					t.Errorf("unexpected request to %s", r.URL.Path)
				}
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
					return
				}
				data := string(body)
				if !strings.Contains(data, "instructions") || !strings.Contains(data, "question") ||
					strings.Contains(data, "fixture-key") || strings.Contains(data, "private-id") {
					t.Error("unexpected provider payload")
				}
				if calls.Add(1) > 1 {
					http.Error(w, "private details", http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				for _, chunk := range p.chunks {
					if p.api == config.Messages {
						var event struct{ Type string }
						if err := json.Unmarshal([]byte(chunk), &event); err != nil {
							t.Error(err)
							return
						}
						fmt.Fprintf(w, "event: %s\n", event.Type)
					}
					fmt.Fprintf(w, "data: %s\n\n", chunk)
				}
			}
			upstream := httptest.NewServer(http.HandlerFunc(handler))
			defer upstream.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			model, err := NewModel(ctx, &config.LLM{
				API: p.api, BaseURL: upstream.URL + "/v1", APIKey: "fixture-key",
				ModelID: "fixture", MaxTokens: 256, ContextWindow: 32768,
			})
			if err != nil {
				t.Fatal(err)
			}
			if model.Info.ModelRef != "default" {
				t.Fatal("unexpected server model reference")
			}
			req := &pb.GenerateRequest{
				ModelRef: model.Info.ModelRef, SystemPrompt: "instructions", UserText: "question",
				Options: &pb.GenerationOptions{SessionId: proto.String("private-id")},
			}
			for _, success := range []bool{true, false} {
				stream, err := model.Generate(ctx, Grant{}, req)
				if err != nil {
					t.Fatal(err)
				}
				text := ""
				terminals := 0
				for {
					data, err := stream(ctx)
					if errors.Is(err, io.EOF) {
						break
					}
					if err != nil {
						t.Fatal(err)
					}
					var event pb.GenerateEvent
					if err := proto.Unmarshal(data, &event); err != nil {
						t.Fatal(err)
					}
					text += event.GetTextDelta().GetText()
					if failure := event.GetFailed(); failure != nil {
						terminals++
						if success || strings.Contains(failure.Message, "private") {
							t.Fatal("unexpected or unsanitized failure")
						}
					}
					if end := event.GetFinished(); end != nil {
						terminals++
						if !success || text != "ok" || end.Message.GetUsage().GetTotal() != 4 ||
							end.Message.ModelId != "fixture" || end.Message.Api != p.api ||
							end.Message.Content[0].GetText().GetText() != text {
							t.Fatal("wrong final message", end)
						}
					}
				}
				if terminals != 1 {
					t.Fatal("expected exactly one terminal event")
				}
			}
			if calls.Load() != 2 {
				t.Fatal("unexpected provider retries")
			}
		})
	}
}

func TestTextRequest(t *testing.T) {
	info := TestModel().Info
	instructions := func(baseline bool, content string) *pb.ChatMessage {
		return &pb.ChatMessage{Message: &pb.ChatMessage_SystemContext{
			SystemContext: &pb.SystemContextUpdate{
				Baseline:     baseline,
				Instructions: []*pb.SystemInstruction{{Name: "rule", Content: content}},
			},
		}}
	}
	user := &pb.ChatMessage{Message: &pb.ChatMessage_User{
		User: &pb.UserMessage{Content: []*pb.ContentBlock{textBlock("hello")}},
	}}
	request, err := textRequest(info, &pb.GenerateRequest{Messages: []*pb.ChatMessage{
		instructions(true, "first"), instructions(false, "second"), user,
	}})
	if err != nil || request.System != "second" || len(request.Messages) != 1 {
		t.Fatal("system update lost", err)
	}
	for _, invalid := range []*pb.GenerateRequest{
		{}, {UserText: "a", Messages: []*pb.ChatMessage{user}},
		{UserText: "a", MaxTokens: proto.Uint32(9999)},
		{UserText: "a", Temperature: proto.Float64(-1)},
		{Messages: []*pb.ChatMessage{instructions(false, "x"), user}},
		{Messages: []*pb.ChatMessage{{Message: &pb.ChatMessage_User{
			User: &pb.UserMessage{Content: []*pb.ContentBlock{{}}},
		}}}},
	} {
		if _, err := textRequest(info, invalid); err == nil {
			t.Fatal("accepted invalid request")
		}
	}
}
