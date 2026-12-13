package llm

import (
	"context"
	"errors"
	"io"
	"testing"

	llm "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
)

func TestGenerateRequiresCurrentGrant(t *testing.T) {
	grant := Grant{
		Account:   "alice",
		SessionID: "session",
		InputID:   "input",
		ModelRef:  DefaultModelRef,
	}
	calls := 0
	model := TestModel()
	model.Generate = func(_ context.Context, g Grant, _ *llm.GenerateRequest) (gw.Source, error) {
		if g != grant {
			t.Fatal("mismatched grant")
		}
		calls++
		return func(context.Context) ([]byte, error) { return nil, io.EOF }, nil
	}
	service := New(model)
	ref, revoke := service.Authorize(grant)
	check := func(s *Service, key []byte, request *llm.GenerateRequest, code string) {
		t.Helper()
		data, err := proto.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.generateFor(t.Context(), key, data)
		if code == "" && err == nil {
			return
		}
		var failure *gw.Error
		if !errors.As(err, &failure) || failure.Code != code {
			t.Fatalf("expected %q, got %v", code, err)
		}
	}
	req := &llm.GenerateRequest{ModelRef: DefaultModelRef}
	check(service, nil, req, "UNAUTHORIZED")
	check(service, make([]byte, 32), req, "UNAUTHORIZED")
	check(New(model), ref, req, "UNAUTHORIZED")
	check(service, ref, &llm.GenerateRequest{ModelRef: "other"}, "UNAUTHORIZED")
	check(service, ref, &llm.GenerateRequest{
		ModelRef: DefaultModelRef,
		Tools:    []*llm.ToolDefinition{{Name: "ToolSearch", ParametersJson: "{}"}},
	}, "")
	check(service, ref, req, "")
	revoke()
	check(service, ref, req, "UNAUTHORIZED")
	if calls != 2 {
		t.Fatal("unexpected calls", calls)
	}
}

func TestAuxiliaryModelUsesRunGrant(t *testing.T) {
	model, err := NewModel(t.Context(), &config.LLM{
		API: config.Responses, BaseURL: "https://example.com/v1", APIKey: "fixture",
		ModelID: "main", AuxiliaryModelID: "extract", ContextWindow: 400000, MaxTokens: 32768,
	})
	if err != nil {
		t.Fatal(err)
	}
	service := New(model)
	query, _ := proto.Marshal(&llm.GetModelInfoRequest{ModelRef: "auxiliary"})
	data, err := service.getModelInfo(t.Context(), nil, query, nil)
	if err != nil {
		t.Fatal(err)
	}
	var info llm.ModelInfo
	if proto.Unmarshal(data, &info) != nil || info.Name != "extract" ||
		info.MaxTokens != 32768 || model.Info.Name != "main" {
		t.Fatal("wrong model metadata")
	}
	ref, revoke := service.Authorize(Grant{ModelRef: DefaultModelRef})
	request := &llm.GenerateRequest{
		ModelRef: "auxiliary",
		Tools:    []*llm.ToolDefinition{{Name: "WebFetch", ParametersJson: "{}"}},
	}
	denied := func() {
		t.Helper()
		data, _ := proto.Marshal(request)
		if _, err := service.generateFor(t.Context(), ref, data); err == nil {
			t.Fatal("unexpected auxiliary generation")
		}
	}
	denied()
	request.Tools = nil
	revoke()
	denied()
}
