package assistant

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
)

func TestProviderFailureAndStop(t *testing.T) {
	for _, mode := range []string{"partial-error", "truncated", "stop"} {
		t.Run(mode, func(t *testing.T) {
			var calls atomic.Int32
			stopped := make(chan struct{})
			handler := func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				send := func(data string) {
					fmt.Fprintf(w, "data: %s\n\n", data)
					w.(http.Flusher).Flush()
				}
				if calls.Add(1) == 1 {
					send(`{"choices":[{"index":0,"delta":{"content":"partial"}}]}`)
					switch mode {
					case "partial-error":
						send(`{"error":{"message":"private upstream details","code":"failure"}}`)
					case "stop":
						select {
						case <-r.Context().Done():
							close(stopped)
						case <-time.After(10 * time.Second):
							t.Error("provider did not receive cancellation")
						}
					}
					return
				}
				if strings.Contains(string(body), "partial") {
					t.Error("partial answer entered history")
				}
				send(`{"choices":[{"index":0,"delta":{"role":"assistant","content":"next"}}]}`)
				send(`{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`)
				send("[DONE]")
			}
			upstream := httptest.NewServer(http.HandlerFunc(handler))
			t.Cleanup(upstream.Close)
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			t.Cleanup(cancel)
			model, err := llm.NewModel(ctx, &config.LLM{
				API: config.ChatCompletions, BaseURL: upstream.URL + "/v1", APIKey: "test",
				ModelID: "example", ModelRef: "default", ContextWindow: 32768, MaxTokens: 1024,
			})
			if err != nil {
				t.Fatal(err)
			}
			path := socketPath(t)
			startAgent(t, path)
			host := onlineWithModel(t, path, model)
			session, err := host.Create(ctx, "alice", creation)
			if err != nil {
				t.Fatal(err)
			}
			id := session.SessionId
			events := watch(t, ctx, host, "alice", id)
			run, err := host.Start(ctx, "alice", id, first, "first")
			if err != nil {
				t.Fatal(err)
			}
			status := agent.AgentRunStatus_AGENT_RUN_STATUS_FAILED
			if mode == "stop" {
				for {
					event, err := events.Next(ctx)
					if err != nil {
						t.Fatal(err)
					}
					if event.GetRunCompleted() != nil {
						t.Fatal("generation stopped before interrupt")
					}
					if event.GetAgentMessageDelta().GetDelta() == "partial" {
						break
					}
				}
				_, err := host.Interrupt(ctx, "alice", id, run.RunId)
				if err != nil {
					t.Fatal(err)
				}
				select {
				case <-stopped:
				case <-ctx.Done():
					t.Fatal("cancellation was not forwarded")
				}
				status = interrupted
			}
			text := finish(t, ctx, events, run.RunId, status)
			if mode != "stop" && text != "partial" {
				t.Fatalf("partial output lost: %q", text)
			}
			follow, err := host.Start(ctx, "alice", id, second, "next")
			if err != nil {
				t.Fatal(err)
			}
			if finish(t, ctx, events, follow.RunId, completed) != "next" || calls.Load() != 2 {
				t.Fatal("unexpected replay or missing follow-up")
			}
		})
	}
}
