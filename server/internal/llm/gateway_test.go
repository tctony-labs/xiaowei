package llm

import (
	"context"
	"errors"
	"io"
	"testing"

	llm "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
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
		ModelRef: DefaultModelRef, Tools: []*llm.ToolDefinition{{Name: "unsupported"}},
	}, "INVALID_ARGUMENT")
	check(service, ref, req, "")
	revoke()
	check(service, ref, req, "UNAUTHORIZED")
	if calls != 1 {
		t.Fatal("unexpected calls", calls)
	}
}
