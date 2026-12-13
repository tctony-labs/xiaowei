package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/server"
	"google.golang.org/protobuf/proto"
)

// Only verify.mjs supplies an isolated project and a disposable account.
func TestComposeAgentReplacement(t *testing.T) {
	project := os.Getenv("XIAOWEI_DEPLOY_TEST_PROJECT")
	if project == "" {
		t.Skip("run through server/deploy/verify.mjs")
	}
	root := os.Getenv("XIAOWEI_DEPLOY_TEST_ROOT")
	if !strings.HasPrefix(project, "xiaowei-delivery-") || root == "" {
		t.Fatal("expected isolated Compose project")
	}
	fixture := authFixture{address: os.Getenv("XIAOWEI_DEPLOY_TEST_ADDRESS")}
	c := connectChat(t, fixture, os.Getenv("XIAOWEI_DEPLOY_TEST_TOKEN"))
	before := c.observe(t)
	send := func(session, input, text string) string {
		t.Helper()
		sent := new(pb.SendResponse)
		request := &pb.SendRequest{SessionId: session, InputId: input, Text: text}
		c.request(t, "invoke", "Send", request, sent)
		if sent.Code != 0 || sent.GetData().GetRunId() == "" {
			t.Fatal("send failed", sent.Code)
		}
		return sent.Data.RunId
	}
	first := send(before.SessionId, "01912345-1234-7890-8012-345678901237",
		"Count from one to 500, one number per line, without skipping any numbers.")
	for {
		update := c.next(t)
		if delta := update.GetDelta(); delta.GetRunId() == first && delta.Text != "" {
			break
		}
		if run := update.GetRun(); run != nil && run.Status != inProgress {
			t.Fatal("first generation ended before text arrived")
		}
	}

	replace := exec.CommandContext(t.Context(), "docker", "compose", "--project-name", project,
		"--project-directory", root, "--file", root+"/compose.yaml", "up", "--detach",
		"--no-deps", "--force-recreate", "--wait", "--wait-timeout", "60", "agent")
	replace.Stderr = os.Stderr
	if err := replace.Run(); err != nil {
		t.Fatal(err)
	}
	c.expectInterruption(t)
	if me := wsMe(t, c.socket, c.generation); me.Code != 0 || me.GetData().GetUser() == nil {
		t.Fatal("account connection did not survive Agent replacement")
	}
	after := c.observe(t)
	if before.SessionId == after.SessionId || len(after.GetSnapshot().Runs) != 0 {
		t.Fatal("expected a fresh conversation without replay")
	}
	second := send(after.SessionId, "01912345-1234-7890-8012-345678901238", "Reply with OK.")
	if c.terminal(t, second).Status != pb.ConversationStatus_CONVERSATION_STATUS_COMPLETED {
		t.Fatal("new Agent did not complete the next turn")
	}
}

func (c *chatClient) expectInterruption(t *testing.T) {
	t.Helper()
	// A live model may have queued more chunks before the container stopped.
	for i := 0; ; i++ {
		id := "c:interrupted:" + strconv.Itoa(i)
		wsWrite(t, c.socket, map[string]any{
			"v": 1, "generation": c.generation, "op": "stream.next",
			"id": id, "target": c.stream, "optionsBytes": 0,
		}, nil)
		header, payload := wsRead(t, c.socket)
		if string(header["op"]) == `"stream.end"` {
			var target string
			if json.Unmarshal(header["target"], &target) != nil || target != c.stream {
				t.Fatal("unexpected stream ended")
			}
			requireUnavailable(t, header)
			reply, _ := wsRead(t, c.socket)
			requireUnavailable(t, reply)
			return
		}
		var response pb.ObserveResponse
		if proto.Unmarshal(payload, &response) != nil || response.Data == nil {
			t.Fatal("invalid queued update")
		}
		if run := response.Data.GetRun(); run != nil && run.Status != inProgress {
			t.Fatal("first generation finished before replacement")
		}
	}
}

func requireUnavailable(t *testing.T, header map[string]json.RawMessage) {
	t.Helper()
	var failure struct{ Code string }
	if json.Unmarshal(header["error"], &failure) != nil || failure.Code != "OWNER_UNAVAILABLE" {
		t.Fatal("expected explicit stream interruption", string(header["error"]))
	}
}
