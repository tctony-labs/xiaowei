package assistant

import (
	"context"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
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

// Explicit opt-in: exercise public HTTPS, auxiliary extraction and result replay.
func TestLiveWebFetch(t *testing.T) {
	file := os.Getenv("XIAOWEI_TEST_LLM_CONFIG")
	if file == "" {
		t.Skip("set XIAOWEI_TEST_LLM_CONFIG to exercise WebFetch")
	}
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LLM == nil || cfg.LLM.AuxiliaryModelID == "" {
		t.Skip("WebFetch requires an auxiliary model")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	model, err := llm.NewModel(ctx, cfg.LLM)
	if err != nil {
		t.Fatal(err)
	}
	var extracted, replayed atomic.Bool
	aux := model.Auxiliary
	if model.Info.Name != cfg.LLM.ModelID || aux.Info.Name != cfg.LLM.AuxiliaryModelID {
		t.Fatal("incorrect model routing")
	}
	original := aux.Generate
	aux.Generate = func(ctx context.Context, g llm.Grant,
		req *pb.GenerateRequest) (gw.Source, error) {
		for _, m := range req.Messages {
			for _, block := range m.GetUser().GetContent() {
				if strings.Contains(block.GetText().GetText(), "Example Domain") {
					extracted.Store(true)
				}
			}
		}
		return original(ctx, g, req)
	}
	primary := model.Generate
	model.Generate = func(ctx context.Context, g llm.Grant,
		req *pb.GenerateRequest) (gw.Source, error) {
		for _, m := range req.Messages {
			if r := m.GetToolResult(); r != nil && r.ToolName == "WebFetch" && !r.IsError {
				replayed.Store(true)
			}
		}
		return primary(ctx, g, req)
	}
	path := socketPath(t)
	startAgent(t, path)
	s := onlineWithModel(t, path, model)
	session, err := s.Create(ctx, "live", creation)
	if err != nil {
		t.Fatal(err)
	}
	events := watch(t, ctx, s, "live", session.SessionId)
	prompt := "请调用 WebFetch 读取 https://example.com/，只回复英文标题。"
	run, err := s.Start(ctx, "live", session.SessionId, first, prompt)
	if err != nil {
		t.Fatal(err)
	}
	text := finish(t, ctx, events, run.RunId, completed)
	if !extracted.Load() || !replayed.Load() || !strings.Contains(text, "Example Domain") {
		t.Fatalf("WebFetch incomplete: extraction=%t replay=%t", extracted.Load(), replayed.Load())
	}
}

func TestLiveDeferredTime(t *testing.T) {
	file := os.Getenv("XIAOWEI_TEST_LLM_CONFIG")
	if file == "" {
		t.Skip("set XIAOWEI_TEST_LLM_CONFIG to exercise discovery")
	}
	cfg, err := config.Load(file)
	if err != nil || cfg.LLM == nil {
		t.Fatal("invalid model config")
	}
	cfg.LLM.AuxiliaryModelID = ""
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	model, err := llm.NewModel(ctx, cfg.LLM)
	if err != nil {
		t.Fatal(err)
	}
	var search, clock atomic.Bool
	primary := model.Generate
	model.Generate = func(ctx context.Context, g llm.Grant,
		req *pb.GenerateRequest) (gw.Source, error) {
		for _, m := range req.Messages {
			if result := m.GetToolResult(); result != nil && !result.IsError {
				switch result.ToolName {
				case "ToolSearch":
					search.Store(true)
				case "CurrentTime":
					clock.Store(true)
				}
			}
		}
		return primary(ctx, g, req)
	}
	path := socketPath(t)
	startAgent(t, path)
	s := onlineWithModel(t, path, model)
	session, err := s.Create(ctx, "live", creation)
	if err != nil {
		t.Fatal(err)
	}
	events := watch(t, ctx, s, "live", session.SessionId)
	prompt := "请先调用 ToolSearch 搜索时间，然后调用找到的时间工具，只回复 UTC 时间。"
	run, err := s.Start(ctx, "live", session.SessionId, first, prompt)
	if err != nil {
		t.Fatal(err)
	}
	if finish(t, ctx, events, run.RunId, completed) == "" || !search.Load() || !clock.Load() {
		t.Fatal("missing tool search or clock result")
	}
}
