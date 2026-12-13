package llm

import (
	"context"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	llm "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"google.golang.org/protobuf/proto"
)

const ModelRef = "test-text"

func Methods() []gw.Method {
	methods := llm.File_xiaowei_llm_llm_proto.Services().ByName("Llm").Methods()
	info := &pb.RouteRegistration{
		Route: gw.RouteFor(methods.ByName("GetModelInfo")),
		Kind:  pb.MethodKind_METHOD_KIND_UNARY, MaxConcurrency: 32, TimeoutMs: 5000,
	}
	return []gw.Method{{Registration: info, Handle: getModelInfo}}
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
