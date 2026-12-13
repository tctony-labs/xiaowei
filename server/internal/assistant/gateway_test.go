package assistant

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
)

const creation = "01912345-1234-7890-8012-345678901234"

func socketPath(t *testing.T) string {
	t.Helper()
	// macOS test temp paths can exceed the Unix socket limit.
	dir, err := os.MkdirTemp("/tmp", "xw-agent-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return filepath.Join(dir, "gateway.sock")
}

func startAgent(t *testing.T, path string) {
	t.Helper()
	binary := os.Getenv("XIAOWEI_TEST_AGENT_BIN")
	if binary == "" {
		t.Skip("run just test to exercise the Rust binary")
	}
	cmd := exec.Command(binary)
	cmd.Env = []string{"XIAOWEI_AGENT_SOCKET=" + path}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Kill()
		cmd.Wait()
	})
}

func online(t *testing.T, path string) *Server {
	t.Helper()
	return onlineWithModel(t, path, llm.TestModel())
}

func onlineWithModel(t *testing.T, path string, model llm.Model,
	servers ...config.MCPServer) *Server {
	t.Helper()
	server, err := Listen(path, model, servers...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.Close)
	deadline := time.Now().Add(8 * time.Second)
	for server.current() == nil {
		if time.Now().After(deadline) {
			t.Fatal("Agent did not connect")
		}
		time.Sleep(10 * time.Millisecond)
	}
	return server
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var failure *gw.Error
	if !errors.As(err, &failure) || failure.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestUnavailable(t *testing.T) {
	path := socketPath(t)
	server, err := Listen(path, llm.TestModel())
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	_, err = server.Create(t.Context(), "alice", creation)
	requireCode(t, err, "OWNER_UNAVAILABLE")
}

func TestAgentConnection(t *testing.T) {
	path := socketPath(t)
	startAgent(t, path)
	s := online(t, path)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	second, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	second.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := second.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
		t.Fatal("second connection was not rejected")
	}
	_, err = s.Create(ctx, "alice", "invalid")
	requireCode(t, err, "INVALID_ARGUMENT")
	session, err := s.Create(ctx, "alice", creation)
	if err != nil {
		t.Fatal(err)
	}
	if session.ModelName != "Test Text" || session.ProviderName != "test" ||
		session.Config.ModelRef != llm.DefaultModelRef || session.ModelInfoWarning != nil {
		t.Fatal("model information was not resolved through the reverse call")
	}
	repeat, err := s.Create(ctx, "alice", creation)
	if err != nil || repeat.SessionId != session.SessionId {
		t.Fatal("creation was not idempotent", err)
	}
	_, err = s.Create(ctx, "bob", creation)
	requireCode(t, err, "UNAUTHORIZED")
	s.Close()
	again := online(t, path)
	if _, err := again.Create(ctx, "alice", creation); err != nil {
		t.Fatal(err)
	}
}

func TestRestartWithExistingSocket(t *testing.T) {
	path := socketPath(t)
	old, err := gw.Listen(path)
	if err != nil {
		t.Fatal(err)
	}
	old.SetUnlinkOnClose(false)
	defer old.Close()

	if other, err := Listen(path, llm.TestModel()); err == nil {
		other.Close()
		t.Fatal("replaced an active listener")
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	restarted, err := Listen(path, llm.TestModel())
	if err != nil {
		t.Fatalf("failed to reclaim a stale socket: %v", err)
	}
	restarted.Close()

	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if other, err := Listen(path, llm.TestModel()); err == nil {
		other.Close()
		t.Fatal("replaced a regular file")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "keep" {
		t.Fatal("changed a regular file")
	}
}
