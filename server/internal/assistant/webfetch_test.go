package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
)

// The shared fetcher reaches loopback on a custom port but must still verify TLS.
func TestWebFetchLocalTLSFailure(t *testing.T) {
	var connected atomic.Bool
	page := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("WebFetch accepted an untrusted certificate")
	}))
	page.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			connected.Store(true)
		}
	}
	page.StartTLS()
	defer page.Close()

	var calls atomic.Int32
	handler := func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model    string
			Tools    []struct{ Function struct{ Name string } }
			Messages []struct {
				Role    string
				Content json.RawMessage
				ID      string `json:"tool_call_id"`
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if req.Model != "primary" || len(req.Tools) != 2 || req.Tools[1].Function.Name != "ToolSearch" ||
			req.Tools[0].Function.Name != "WebFetch" {
			t.Error("missing WebFetch on primary model")
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(delta string, reason string) {
			fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":%s,"+
				"\"finish_reason\":%q}]}\n\ndata: [DONE]\n\n", delta, reason)
		}
		switch calls.Add(1) {
		case 1:
			args := fmt.Sprintf(`{"url":%q,"prompt":"title"}`, page.URL)
			send(fmt.Sprintf(`{"role":"assistant","tool_calls":[{"index":0,"id":"call_1",`+
				`"type":"function","function":{"name":"WebFetch","arguments":%q}}]}`, args),
				"tool_calls")
		case 2:
			result := req.Messages[len(req.Messages)-1]
			if result.Role != "tool" || result.ID != "call_1" ||
				!strings.Contains(string(result.Content), "网页网络请求失败") {
				t.Error("expected a matching WebFetch failure")
			}
			send(`{"role":"assistant","content":"failed"}`, "stop")
		default:
			t.Error("unexpected generation")
		}
	}
	upstream := httptest.NewServer(http.HandlerFunc(handler))
	defer upstream.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	model, err := llm.NewModel(ctx, &config.LLM{
		API: config.ChatCompletions, BaseURL: upstream.URL + "/v1", APIKey: "test",
		ModelID: "primary", AuxiliaryModelID: "extract", ContextWindow: 32768, MaxTokens: 1024,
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
	if session.AutoTitleEnabled {
		t.Fatal("a single server conversation should not generate extra title requests")
	}
	events := watch(t, ctx, host, "alice", session.SessionId)
	run, err := host.Start(ctx, "alice", session.SessionId, first, "read the page")
	if err != nil {
		t.Fatal(err)
	}
	if finish(t, ctx, events, run.RunId, completed) != "failed" || calls.Load() != 2 {
		t.Fatal("tool loop did not finish")
	}
	if !connected.Load() {
		t.Fatal("WebFetch did not connect to the local page")
	}
}
