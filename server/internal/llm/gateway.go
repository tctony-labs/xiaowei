package llm

import (
	"context"
	"crypto/rand"
	"sync"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	llm "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"google.golang.org/protobuf/proto"
)

const ModelRef = "test-text"

type Grant struct {
	Account   string
	SessionID string
	InputID   string
	ModelRef  string
}

type GenerateFunc func(context.Context, Grant, *llm.GenerateRequest) (gw.Source, error)

// A service and all of its grants belong to exactly one Gateway connection.
type Service struct {
	generate GenerateFunc
	mu       sync.Mutex
	grants   map[string]Grant
}

func New(generate GenerateFunc) *Service {
	return &Service{generate: generate, grants: make(map[string]Grant)}
}

func (s *Service) Authorize(grant Grant) ([]byte, func()) {
	ref := make([]byte, 32)
	rand.Read(ref)
	key := string(ref)
	s.mu.Lock()
	s.grants[key] = grant
	s.mu.Unlock()
	return ref, func() {
		s.mu.Lock()
		delete(s.grants, key)
		s.mu.Unlock()
	}
}

func (s *Service) Methods() []gw.Method {
	methods := llm.File_xiaowei_llm_llm_proto.Services().ByName("Llm").Methods()
	info := &pb.RouteRegistration{
		Route: gw.RouteFor(methods.ByName("GetModelInfo")),
		Kind:  pb.MethodKind_METHOD_KIND_UNARY, MaxConcurrency: 32, TimeoutMs: 5000,
	}
	generate := &pb.RouteRegistration{
		Route:          gw.RouteFor(methods.ByName("Generate")),
		Kind:           pb.MethodKind_METHOD_KIND_SERVER_STREAMING,
		MaxConcurrency: 32, TimeoutMs: 5000,
		StreamPolicy: gw.DefaultStreamPolicy(),
	}
	return []gw.Method{
		{Registration: info, Handle: getModelInfo},
		{Registration: generate, Open: s.open, AcceptContextRef: true},
	}
}

func getModelInfo(_ context.Context, _ *gw.Peer, data, _ []byte) ([]byte, error) {
	var request llm.GetModelInfoRequest
	if proto.Unmarshal(data, &request) != nil {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid model query"}
	}
	if request.ModelRef != ModelRef {
		return nil, &gw.Error{Code: "NOT_FOUND", Message: "model unavailable"}
	}
	return proto.Marshal(&llm.ModelInfo{
		ModelRef: ModelRef, ProviderName: "test", Name: "Test Text",
		Input:         []llm.ModelInput{llm.ModelInput_MODEL_INPUT_TEXT},
		ContextWindow: 65536, MaxTokens: 4096,
	})
}

func (s *Service) open(ctx context.Context, _ *gw.Peer, data []byte) (gw.Source, error) {
	return s.generateFor(ctx, gw.ContextRef(ctx), data)
}

func (s *Service) generateFor(ctx context.Context, ref, data []byte) (gw.Source, error) {
	s.mu.Lock()
	grant, ok := s.grants[string(ref)]
	s.mu.Unlock()
	if !ok {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "unknown run context"}
	}
	var request llm.GenerateRequest
	if proto.Unmarshal(data, &request) != nil {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid generation request"}
	}
	if request.ModelRef != grant.ModelRef {
		return nil, &gw.Error{Code: "UNAUTHORIZED", Message: "model not allowed"}
	}
	if len(request.Tools) != 0 {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "tools unavailable"}
	}
	for _, message := range request.Messages {
		if len(message.GetSystemContext().GetToolsAdded()) != 0 || message.GetToolResult() != nil {
			return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "tools unavailable"}
		}
	}
	return s.generate(ctx, grant, &request)
}
