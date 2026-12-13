package assistant

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
)

// Explicit opt-in only. Use the same config loader and provider as the Go server.
func TestLiveModel(t *testing.T) {
	file := os.Getenv("XIAOWEI_TEST_LLM_CONFIG")
	if file == "" {
		t.Skip("set XIAOWEI_TEST_LLM_CONFIG to exercise a real model")
	}
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LLM == nil || os.Getenv("XIAOWEI_TEST_AGENT_BIN") == "" {
		t.Fatal("live tests require llm config and a built Rust Agent")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	model, err := llm.NewModel(ctx, cfg.LLM)
	if err != nil {
		t.Fatal(err)
	}
	path := socketPath(t)
	startAgent(t, path)
	s := onlineWithModel(t, path, model)
	session, err := s.Create(ctx, "live", creation)
	if err != nil {
		t.Fatal(err)
	}
	if session.ModelName != cfg.LLM.ModelID || session.ProviderName != cfg.LLM.API {
		t.Fatal("model metadata mismatch")
	}
	events := watch(t, ctx, s, "live", session.SessionId)
	for _, turn := range []struct{ id, input string }{
		{first, "请记住代号 QX7319。只回复这个代号。"},
		{second, "上条消息中的代号是什么？只回复代号。"},
	} {
		run, err := s.Start(ctx, "live", session.SessionId, turn.id, turn.input)
		if err != nil {
			t.Fatal(err)
		}
		answer := finish(t, ctx, events, run.RunId, completed)
		if !strings.Contains(answer, "QX7319") {
			t.Fatal("model did not return the expected code")
		}
		t.Logf("%s completed a streamed turn", cfg.LLM.API)
	}
}
