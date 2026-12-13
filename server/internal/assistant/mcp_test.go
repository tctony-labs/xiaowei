package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
)

func TestSharedMCPAcrossAccounts(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var connections, calls atomic.Int32
	mcp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer mock-private" {
			t.Error("missing configured authorization")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID     json.RawMessage
			Method string
			Params struct{ Name string }
		}
		if json.NewDecoder(r.Body).Decode(&req) != nil {
			t.Error("invalid MCP request")
			return
		}
		var result string
		switch req.Method {
		case "initialize":
			connections.Add(1)
			result = `{"protocolVersion":"2025-11-25","serverInfo":{"name":"mock","version":"1"},` +
				`"capabilities":{"tools":{}}}`
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
			return
		case "tools/list":
			result = `{"tools":[{"name":"weather","description":"weather forecast",` +
				`"inputSchema":{"type":"object","properties":{}}}]}`
		case "tools/call":
			if req.Params.Name != "weather" {
				t.Error("wrong tool")
			}
			calls.Add(1)
			result = `{"content":[{"type":"text","text":"sunny"}]}`
		default:
			t.Error("unexpected MCP method", req.Method)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":%s}`, req.ID, result)
	}))
	defer mcp.Close()

	var requests atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		body := string(raw)
		if err != nil || strings.Contains(body, "mock-private") || strings.Contains(body, mcp.URL) {
			t.Error("model received MCP connection settings or invalid input")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(content, reason string) {
			fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":%s,"+
				"\"finish_reason\":%q}]}\n\ndata: [DONE]\n\n", content, reason)
		}
		call := func(id, name, args string) {
			send(fmt.Sprintf(`{"role":"assistant","tool_calls":[{"index":0,"id":%q,`+
				`"type":"function","function":{"name":%q,"arguments":%q}}]}`, id, name, args), "tool_calls")
		}
		switch requests.Add(1) {
		case 1, 4:
			if strings.Contains(body, "mcp__lab__weather") || !strings.Contains(body, "ToolSearch") {
				t.Error("session must discover tools independently")
			}
			call("search", "ToolSearch", `{"query":"weather"}`)
		case 2, 5:
			if !strings.Contains(body, `"name":"mcp__lab__weather"`) {
				t.Error("MCP declaration not loaded")
			}
			call("weather", "mcp__lab__weather", "{}")
		case 3, 6:
			if !strings.Contains(body, "sunny") {
				t.Error("tool result not replayed")
			}
			send(`{"role":"assistant","content":"sunny"}`, "stop")
		default:
			t.Error("unexpected generation")
			send(`{"role":"assistant","content":"error"}`, "stop")
		}
	}))
	defer upstream.Close()
	path := filepath.Join(t.TempDir(), "server.yaml")
	yaml := fmt.Sprintf(`database: {host: localhost, name: mock, user: fixture, password: fixture}
llm:
  api: openai-completions
  base_url: %s/v1
  api_key: fixture
  model_id: fixture
  context_window: 32768
  max_tokens: 1024
mcp:
  servers:
    - id: lab
      url: %s/mcp
      bearer_token: mock-private
`, upstream.URL, mcp.URL)
	if err := os.WriteFile(path, []byte(yaml), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	model, err := llm.NewModel(ctx, cfg.LLM)
	if err != nil {
		t.Fatal(err)
	}
	socket := socketPath(t)
	startAgent(t, socket)
	server := onlineWithModel(t, socket, model, cfg.MCP.Servers...)
	for _, user := range []string{"alice", "bob"} {
		events, err := server.Observe(ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		run, err := server.Start(ctx, user, events.Snapshot.SessionId, first, "weather")
		if err != nil {
			t.Fatal(err)
		}
		if finish(t, ctx, events, run.RunId, completed) != "sunny" {
			t.Fatal("missing answer")
		}
		events.Cancel()
	}
	if calls.Load() != 2 || connections.Load() != 1 {
		t.Fatalf("expected two calls on one connection, got %d on %d", calls.Load(), connections.Load())
	}
}

// Failed MCP discovery must not block chat. The same Rust process must load the
// new Go snapshot after reconnecting, without any account-specific configuration.
func TestMCPFailureAndGoRestart(t *testing.T) {
	seen := make(chan string, 8)
	failed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case seen <- r.Header.Get("Authorization"):
		default:
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failed.Close()
	path := socketPath(t)
	startAgent(t, path)
	for _, key := range []string{"first", "second", ""} {
		var servers []config.MCPServer
		if key != "" {
			servers = []config.MCPServer{{ID: "test", URL: failed.URL, BearerToken: key}}
		}
		server := onlineWithModel(t, path, llm.TestModel(), servers...)
		if key != "" {
			select {
			case auth := <-seen:
				if auth != "Bearer "+key {
					t.Fatal("stale MCP credentials after Go restart")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("Agent did not load snapshot on connection")
			}
		}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		session, err := server.Create(ctx, "alice", creation)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		events := watch(t, ctx, server, "alice", session.SessionId)
		run, err := server.Start(ctx, "alice", session.SessionId, first, "hello")
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		text := finish(t, ctx, events, run.RunId, completed)
		cancel()
		if !strings.Contains(text, "hello") {
			t.Fatal("ordinary chat blocked")
		}
		if key == "" {
			select {
			case <-seen:
				t.Fatal("Agent retained a removed MCP endpoint")
			case <-time.After(1200 * time.Millisecond):
			}
		}
		server.Close()
	}
}
