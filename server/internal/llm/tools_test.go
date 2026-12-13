package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sky-valley/pi/ai"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
)

func toolEvents(api string) []string {
	const item = `"type":"function_call","id":"fc","call_id":"call1","name":"WebFetch"`
	const completed = `{` + item + `,"arguments":"{\"url\":\"page\"}","status":"completed"}`
	switch api {
	case config.ChatCompletions:
		return []string{
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call1",` +
				`"type":"function","function":{"name":"WebFetch","arguments":"{\"url\":"}}]}}]}`,
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,` +
				`"function":{"arguments":"\"page\"}"}}]},"finish_reason":"tool_calls"}]}`,
			"[DONE]",
		}
	case config.Responses:
		return []string{
			`{"type":"response.output_item.added","output_index":0,"item":{` + item + `}}`,
			`{"type":"response.function_call_arguments.delta","output_index":0,` +
				`"item_id":"fc","delta":"{\"url\":\"page\"}"}`,
			`{"type":"response.output_item.done","output_index":0,"item":` + completed + `}`,
			`{"type":"response.completed","response":{"status":"completed","output":[` +
				completed + `]}}`,
		}
	case config.Messages:
		return []string{
			`{"type":"message_start","message":{"id":"m","usage":{"input_tokens":3}}}`,
			`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use",` +
				`"name":"WebFetch","id":"call1","input":{}}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta",` +
				`"partial_json":"{\"url\":\"page\"}"}}`,
			`{"type":"content_block_stop","index":0}`,
			`{"type":"message_delta","delta":{"stop_reason":"tool_use"},` +
				`"usage":{"output_tokens":1}}`,
			`{"type":"message_stop"}`,
		}
	case config.Gemini:
		return []string{
			`{"candidates":[{"content":{"parts":[{"thoughtSignature":"c2ln","functionCall":` +
				`{"id":"call1","name":"WebFetch","args":{"url":"page"}}}]},` +
				`"finishReason":"STOP"}]}`,
		}
	}
	return nil
}

func TestToolRoundTrip(t *testing.T) {
	for _, p := range protocols {
		t.Run(p.api, func(t *testing.T) {
			var calls atomic.Int32
			handler := func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				raw := string(body)
				if err != nil || !strings.Contains(raw, "WebFetch") ||
					!strings.Contains(raw, "url") {
					t.Errorf("tool declaration missing: %s", raw)
					return
				}
				chunks := toolEvents(p.api)
				if calls.Add(1) == 2 {
					if !strings.Contains(raw, "call1") || !strings.Contains(raw, "page") ||
						!strings.Contains(raw, "fixture-result") {
						t.Errorf("missing tool history: %s", raw)
					}
					if p.api == config.Gemini && !strings.Contains(raw, "c2ln") {
						t.Error("missing thought signature")
					}
					chunks = p.chunks
				}
				writeEvents(t, w, p.api, chunks)
			}
			upstream := httptest.NewServer(http.HandlerFunc(handler))
			defer upstream.Close()
			id := "fixture"
			if p.api == config.Gemini {
				// Gemini 3 requires matching function IDs on calls and results.
				id = "gemini-3-fixture"
			}
			model, err := NewModel(t.Context(), &config.LLM{
				API: p.api, BaseURL: upstream.URL + "/v1", APIKey: "fixture-key",
				ModelID: id, AuxiliaryModelID: "aux", MaxTokens: 256, ContextWindow: 32768,
			})
			if err != nil {
				t.Fatal(err)
			}
			testToolHistory(t, New(model))
		})
	}
}

func testToolHistory(t *testing.T, service *Service) {
	t.Helper()
	ref, revoke := service.Authorize(Grant{ModelRef: DefaultModelRef})
	defer revoke()
	req := &pb.GenerateRequest{ModelRef: DefaultModelRef, Messages: []*pb.ChatMessage{
		{Message: &pb.ChatMessage_SystemContext{SystemContext: &pb.SystemContextUpdate{
			Baseline: true, ToolsAdded: []*pb.ToolDefinition{{
				Name: "WebFetch", Description: "read",
				ParametersJson: `{"type":"object","properties":{"url":{"type":"string"}}}`,
			}},
		}}},
		{Message: &pb.ChatMessage_User{User: &pb.UserMessage{
			Content: []*pb.ContentBlock{textBlock("read")},
		}}},
	}}
	generate := func() *pb.AssistantMessage {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		data, _ := proto.Marshal(req)
		stream, err := service.generateFor(ctx, ref, data)
		if err != nil {
			t.Fatal(err)
		}
		for {
			data, err := stream(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var event pb.GenerateEvent
			if err := proto.Unmarshal(data, &event); err != nil {
				t.Fatal(err)
			}
			if event.GetFailed() != nil {
				t.Fatal(event.GetFailed())
			}
			if event.GetFinished() != nil {
				return event.GetFinished().Message
			}
		}
	}
	msg := generate()
	call := msg.Content[0].GetToolCall()
	expectedID := "call1"
	if msg.Api == config.Responses {
		// Pi keeps the Responses item ID with its call ID for replay.
		expectedID += "|fc"
	}
	if msg.StopReason != pb.FinishReason_FINISH_REASON_TOOL_USE || call.GetId() != expectedID ||
		call.Name != "WebFetch" || call.GetArgumentsJson() != `{"url":"page"}` {
		t.Fatal("invalid tool message", msg)
	}
	req.Messages = append(req.Messages,
		&pb.ChatMessage{Message: &pb.ChatMessage_Assistant{Assistant: msg}},
		&pb.ChatMessage{Message: &pb.ChatMessage_ToolResult{ToolResult: &pb.ToolResultMessage{
			ToolCallId: call.Id, ToolName: call.Name,
			Content: []*pb.ContentBlock{textBlock("fixture-result")},
		}}},
	)
	if answer := generate(); answer.Content[0].GetText().GetText() != "ok" {
		t.Fatal("missing final reply")
	}
}

func writeEvents(t *testing.T, w http.ResponseWriter, api string, chunks []string) {
	w.Header().Set("Content-Type", "text/event-stream")
	for _, chunk := range chunks {
		if api == config.Messages {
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

func TestToolContextUpdates(t *testing.T) {
	initial := &pb.ToolDefinition{Name: "WebFetch", ParametersJson: "{}"}
	contextUpdate := func(update *pb.SystemContextUpdate) *pb.ChatMessage {
		return &pb.ChatMessage{Message: &pb.ChatMessage_SystemContext{SystemContext: update}}
	}
	next := &pb.SystemContextUpdate{ToolsRemoved: []string{"WebFetch"}}
	req := &pb.GenerateRequest{Messages: []*pb.ChatMessage{
		contextUpdate(&pb.SystemContextUpdate{
			Baseline: true, ToolsAdded: []*pb.ToolDefinition{initial},
		}),
		contextUpdate(next),
		{Message: &pb.ChatMessage_User{User: &pb.UserMessage{
			Content: []*pb.ContentBlock{textBlock("question")},
		}}},
	}}
	out, err := textRequest(TestModel().Info, req)
	if err != nil || len(ai.GetCurrentTools(out.Messages)) != 0 {
		t.Fatal("removed tool still visible", err)
	}
	initial.ParametersJson = "[]"
	if _, err := textRequest(TestModel().Info, req); err == nil {
		t.Fatal("accepted invalid parameter schema")
	}
}
