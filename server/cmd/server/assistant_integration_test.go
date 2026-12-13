package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/server"
	"github.com/tctony-labs/xiaowei/server/internal/httpapi/ws"
	"google.golang.org/protobuf/proto"
)

const inProgress = pb.ConversationStatus_CONVERSATION_STATUS_IN_PROGRESS

type chatClient struct {
	socket     *websocket.Conn
	generation string
	routes     map[string]ws.Route
	stream     string
}

func connectChat(t *testing.T, fixture authFixture, token string) *chatClient {
	t.Helper()
	socket, header := wsConnect(t, fixture, token)
	c := &chatClient{socket: socket, routes: make(map[string]ws.Route)}
	var manifest ws.Manifest
	if json.Unmarshal(header["generation"], &c.generation) != nil ||
		json.Unmarshal(header["manifest"], &manifest) != nil || len(manifest.Routes) != 5 {
		t.Fatal("expected authenticated assistant and account routes")
	}
	for _, route := range manifest.Routes {
		c.routes[route.Name] = route
	}
	if c.routes["Assistant/Observe"].Kind != "serverStreaming" ||
		c.routes["Assistant/Send"].Kind != "unary" || c.routes["Assistant/Stop"].Kind != "unary" {
		t.Fatal("invalid assistant routes")
	}
	return c
}

func (c *chatClient) request(
	t *testing.T, op, method string, input, result proto.Message,
) {
	t.Helper()
	id := fmt.Sprintf("c:chat:%d", wsSequence.Add(1))
	header := map[string]any{
		"v": 1, "generation": c.generation, "op": op, "id": id, "optionsBytes": 0,
	}
	if method != "" {
		header["route"] = c.routes["Assistant/"+method]
	} else {
		header["target"] = c.stream
	}
	if op == "stream.open" {
		c.stream = id
	}
	payload, err := proto.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	wsWrite(t, c.socket, header, payload)
	for {
		reply, data := wsRead(t, c.socket)
		if string(reply["op"]) == `"stream.end"` && op == "stream.cancel" {
			continue
		}
		var got string
		if json.Unmarshal(reply["id"], &got) != nil || got != id || len(reply["error"]) > 0 {
			t.Fatalf("%s %s failed: %s", op, method, reply["error"])
		}
		if result != nil {
			if err := proto.Unmarshal(data, result); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
}

func (c *chatClient) next(t *testing.T) *pb.ConversationUpdate {
	t.Helper()
	response := new(pb.ObserveResponse)
	c.request(t, "stream.next", "", nil, response)
	if response.Code != 0 || response.Data == nil {
		t.Fatal("observation failed", response.Code)
	}
	return response.Data
}

func (c *chatClient) observe(t *testing.T) *pb.ConversationUpdate {
	t.Helper()
	c.request(t, "stream.open", "Observe", nil, nil)
	update := c.next(t)
	if update.GetSnapshot() == nil || update.SessionId == "" {
		t.Fatal("missing initial snapshot")
	}
	return update
}

func (c *chatClient) untilDelta(t *testing.T, runID string) {
	t.Helper()
	var itemID string
	for {
		update := c.next(t)
		if item := update.GetItem(); item != nil && item.GetUserText() == "" {
			itemID = item.ItemId
		}
		if delta := update.GetDelta(); delta != nil {
			if delta.RunId != runID || itemID == "" || delta.ItemId != itemID ||
				delta.Text != "part" {
				t.Fatal("unexpected delta", delta)
			}
			return
		}
		if run := update.GetRun(); run != nil && run.Status != inProgress {
			t.Fatal("run ended without text")
		}
	}
}

func (c *chatClient) terminal(t *testing.T, runID string) *pb.ConversationRun {
	t.Helper()
	for {
		run := c.next(t).GetRun()
		if run.GetRunId() == runID && run.Status != inProgress {
			return run
		}
	}
}

func startChatFixture(t *testing.T) (authFixture, chan struct{}, chan struct{}, *atomic.Int32) {
	bin := os.Getenv("XIAOWEI_TEST_AGENT_BIN")
	if bin == "" {
		t.Skip("set XIAOWEI_TEST_AGENT_BIN to run with the Rust Agent")
	}
	f := newAuthFixture(t)
	_, err := f.pool.Exec(t.Context(), `
		WITH other AS (
			INSERT INTO users (user_id) VALUES ('u_0123456789012345678901') RETURNING id
		)
		INSERT INTO email_identities (user_pk, email, password_hash)
		SELECT other.id, 'other@example.com', e.password_hash FROM other, email_identities e
		WHERE e.email='user@example.com'`)
	if err != nil {
		t.Fatal(err)
	}

	// Hold the first two generations after their first delta. Only Stop should cancel upstream.
	var calls atomic.Int32
	resume := make(chan struct{}, 1)
	stopped := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintln(w, `data: {"choices":[{"index":0,"delta":{"content":"part"}}]}`)
		fmt.Fprintln(w)
		w.(http.Flusher).Flush()
		if n <= 2 {
			select {
			case <-r.Context().Done():
				if n == 2 {
					close(stopped)
				}
				return
			case <-time.After(10 * time.Second):
				t.Error("upstream was not released")
				return
			case <-resume:
			}
		}
		fmt.Fprintln(w, `data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`)
		fmt.Fprint(w, "\ndata: [DONE]\n\n")
	}))
	t.Cleanup(upstream.Close)
	file, err := os.OpenFile(f.configPath, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fmt.Fprintf(file, `
llm:
  api: openai-completions
  model_id: fixture
  model_ref: default
  base_url: %s/v1
  env_key: XIAOWEI_TEST_KEY
  context_window: 8192
  max_tokens: 256
`, upstream.URL)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		t.Fatal("cannot configure fixture model")
	}
	t.Setenv("XIAOWEI_TEST_KEY", "fixture")
	dir, err := os.MkdirTemp("/tmp", "xw-chat-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "agent.sock")
	t.Setenv("XIAOWEI_AGENT_SOCKET", path)
	startAuthServer(t, f)
	agent := exec.Command(bin)
	agent.Env = []string{"XIAOWEI_AGENT_SOCKET=" + path}
	agent.Stderr = os.Stderr
	if err := agent.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		agent.Process.Kill()
		agent.Wait()
	})

	return f, resume, stopped, &calls
}

func TestAssistantWebSocket(t *testing.T) {
	f, resume, stopped, calls := startChatFixture(t)
	token := loginFixture(t, f).Tokens.AccessToken
	a := connectChat(t, f, token)
	snap := a.observe(t)
	id := snap.SessionId
	if len(snap.GetSnapshot().Runs) != 0 {
		t.Fatal("new account has history")
	}
	otherLogin := new(pb.LoginResponse)
	login := passwordRequest("other@example.com", f.password, testDeviceID(t))
	loggedIn := requestAuth(f.address, "POST", "/api/Auth/Login", "", login)
	requireAuthResponse(t, loggedIn, 200, 0, otherLogin)
	b := connectChat(t, f, otherLogin.Data.GetAuthenticated().Tokens.AccessToken)
	if b.observe(t).SessionId == id {
		t.Fatal("accounts share a conversation")
	}

	input := &pb.SendRequest{
		SessionId: id, InputId: "01912345-1234-7890-8012-345678901237", Text: "first",
	}
	sent := new(pb.SendResponse)
	invalid := &pb.SendRequest{SessionId: id, InputId: "invalid", Text: "first"}
	a.request(t, "invoke", "Send", invalid, sent)
	if sent.Code != int32(pb.ErrorCode_ERROR_CODE_INVALID_ARGUMENT) || sent.Data != nil {
		t.Fatal("invalid input ID accepted")
	}
	a.request(t, "invoke", "Send", input, sent)
	if sent.Code != 0 || sent.GetData().GetRunId() == "" || sent.Data.InputId != input.InputId {
		t.Fatal("missing send acknowledgement", sent)
	}
	first := sent.Data.RunId
	a.untilDelta(t, first)
	foreign := new(pb.SendResponse)
	b.request(t, "invoke", "Send", input, foreign)
	stop := &pb.StopRequest{SessionId: id, RunId: first}
	status := new(pb.StopResponse)
	b.request(t, "invoke", "Stop", stop, status)
	missing := int32(pb.ErrorCode_ERROR_CODE_NOT_FOUND)
	if foreign.Code != missing || status.Code != missing ||
		status.Data != nil || foreign.Data != nil {
		t.Fatal("foreign account could access the run")
	}

	a.socket.CloseNow()
	resume <- struct{}{}
	a = connectChat(t, f, token)
	snap = a.observe(t)
	if snap.SessionId != id || len(snap.GetSnapshot().Runs) != 1 {
		t.Fatal("reconnect lost conversation")
	}
	run := snap.GetSnapshot().Runs[0]
	if run.Status == inProgress {
		run = a.terminal(t, first)
	}
	if run.RunId != first || run.Status != pb.ConversationStatus_CONVERSATION_STATUS_COMPLETED ||
		len(run.Items) != 2 || run.Items[0].GetUserText() != "first" ||
		run.Items[1].GetAssistantText() != "part" {
		t.Fatal("incomplete run after reconnect", run)
	}

	// An explicit retry over HTTP uses the same authenticated session and input ID.
	retried := requestAuth(f.address, "POST", "/api/Assistant/Send", token, input)
	requireAuthResponse(t, retried, 200, 0, sent)
	if sent.Data.RunId != first {
		t.Fatal("duplicate generation")
	}
	input.Text = "changed"
	a.request(t, "invoke", "Send", input, sent)
	if sent.Code != int32(pb.AssistantErrorCode_ASSISTANT_ERROR_CODE_CONFLICT) || sent.Data != nil {
		t.Fatal("conflicting input accepted")
	}

	input.InputId = "01912345-1234-7890-8012-345678901238"
	a.request(t, "invoke", "Send", input, sent)
	second := sent.GetData().GetRunId()
	a.untilDelta(t, second)
	// A late Stop from the previous turn must not affect the active one.
	late := requestAuth(f.address, "POST", "/api/Assistant/Stop", token, stop)
	requireAuthResponse(t, late, 200, 0, status)
	if status.Data.CancellationRequested {
		t.Fatal("stale stop interrupted a different run")
	}
	a.request(t, "stream.cancel", "", nil, nil)
	snap = a.observe(t)
	runs := snap.GetSnapshot().Runs
	if len(runs) != 2 || runs[1].Status != inProgress || len(runs[1].Items) != 2 ||
		runs[1].Items[1].GetAssistantText() != "part" {
		t.Fatal("cancelling observation stopped generation")
	}
	stop.RunId = second
	a.request(t, "invoke", "Stop", stop, status)
	if !status.GetData().GetCancellationRequested() || !status.Data.Found {
		t.Fatal("stop not acknowledged", status)
	}
	if a.terminal(t, second).Status != pb.ConversationStatus_CONVERSATION_STATUS_INTERRUPTED {
		t.Fatal("missing interruption")
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("stop did not cancel the model request")
	}
	input.InputId = "01912345-1234-7890-8012-345678901239"
	input.Text = "next"
	a.request(t, "invoke", "Send", input, sent)
	if sent.Code != 0 || a.terminal(t, sent.GetData().GetRunId()).Status !=
		pb.ConversationStatus_CONVERSATION_STATUS_COMPLETED || calls.Load() != 3 {
		t.Fatal("failed to continue after interrupt")
	}
}
