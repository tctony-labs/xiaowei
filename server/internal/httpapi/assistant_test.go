package httpapi

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	agent "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/server"
	"github.com/tctony-labs/xiaowei/server/internal/assistant"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func TestAssistantBoundary(t *testing.T) {
	observe := pb.File_xiaowei_server_assistant_proto.Services().Get(0).Methods().ByName("Observe")
	unary := func(context.Context, proto.Message, apiCall) (proto.Message, error) {
		return nil, nil
	}
	if _, err := newAPI(nil, []apiRegistration{{method: observe, handler: unary}}); err == nil {
		t.Fatal("registered a unary handler for a streaming method")
	}

	api := NewAPI(func(context.Context) error { return nil }, nil, config.DefaultAuthRateLimit())
	api.RegisterAssistant(&assistant.Server{})
	handler := NewHandler(api, config.DefaultServerRateLimit())
	for _, method := range []string{"Observe", "Send", "Stop"} {
		r := httptest.NewRequest("POST", "/api/Assistant/"+method, strings.NewReader("{}"))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		var response pb.BaseResponse
		want := pb.ErrorCode_ERROR_CODE_UNAUTHENTICATED
		if method == "Observe" {
			want = pb.ErrorCode_ERROR_CODE_NOT_FOUND
		}
		if protojson.Unmarshal(w.Body.Bytes(), &response) != nil || response.Code != int32(want) {
			t.Fatalf("unexpected HTTP access to %s: %s", method, w.Body)
		}
	}

	for _, tc := range []struct {
		method string
		input  proto.Message
	}{
		{"Send", &pb.SendRequest{}},
		{"Send", &pb.SendRequest{SessionId: "s", InputId: "i", Text: "  "}},
		{"Send", &pb.SendRequest{SessionId: "s", InputId: "i", Text: strings.Repeat("x", 65537)}},
		{"Stop", &pb.StopRequest{SessionId: "s"}},
	} {
		entry := api.methods["/api/Assistant/"+tc.method]
		_, failure := entry.invoke(t.Context(), tc.input, apiCall{})
		if failure == nil || failure.code != int32(pb.ErrorCode_ERROR_CODE_INVALID_ARGUMENT) {
			t.Fatal("expected invalid argument", tc.method, failure)
		}
	}
}

func TestConversationHidesInternalItems(t *testing.T) {
	run := conversationRun(&agent.AgentRun{
		RunId: "r", InputId: "i", Status: agent.AgentRunStatus_AGENT_RUN_STATUS_FAILED,
		Error: proto.String("private"), ProviderName: "private",
		Items: []*agent.AgentItem{
			{Content: &agent.AgentItem_Reasoning{
				Reasoning: &agent.AgentReasoning{Text: "private"},
			}},
			{Content: &agent.AgentItem_ToolCall{ToolCall: &agent.AgentToolCall{Output: "private"}}},
			{Content: &agent.AgentItem_AgentMessage{
				AgentMessage: &agent.AgentMessage{Text: "partial"},
			}},
		},
	})
	if len(run.Items) != 1 || run.Items[0].GetAssistantText() != "partial" ||
		run.Status != pb.ConversationStatus_CONVERSATION_STATUS_FAILED ||
		strings.Contains(run.String(), "private") {
		t.Fatal("invalid failed run projection", run)
	}
}

func TestAssistantOffline(t *testing.T) {
	api := assistantAPI{server: &assistant.Server{}}
	var call apiCall
	call.identity.User.PublicID = "alice"
	stream, err := api.observe(t.Context(), nil, call)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()

	payload, done, err := stream.Next(t.Context())
	var response pb.ObserveResponse
	if err != nil || done || proto.Unmarshal(payload, &response) != nil ||
		response.Code != int32(pb.ErrorCode_ERROR_CODE_UNAVAILABLE) || response.Data != nil {
		t.Fatal("expected unavailable without session data")
	}
	if _, done, err := stream.Next(t.Context()); err != nil || !done {
		t.Fatal("failed observation did not end")
	}
}
