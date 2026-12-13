package llm

import (
	"context"
	"strings"

	"github.com/sky-valley/pi/ai"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
)

// TestModel has no memory. A follow-up can only use history supplied by the Agent.
func TestModel() Model {
	info := &pb.ModelInfo{
		ModelRef: DefaultModelRef, ProviderName: "test", Name: "Test Text",
		Input:         []pb.ModelInput{pb.ModelInput_MODEL_INPUT_TEXT},
		ContextWindow: 65536, MaxTokens: 4096,
	}
	return textModel("test", info, testStream)
}

func testStream(_ context.Context, req *ai.Context,
	_ *ai.SimpleStreamOptions) *ai.AssistantMessageEventStream {
	var input, previous string
	for _, msg := range req.Messages {
		switch m := msg.(type) {
		case ai.UserMessage:
			input = ai.ContentText(m.Content)
		case ai.AssistantMessage:
			previous = ai.ContentText(m.Content)
		}
	}
	const ending = "。祝你今天愉快！"
	reply := "收到你的消息：" + input + ending
	if input == "再短一点" && previous != "" {
		reply = strings.TrimSuffix(previous, ending)
	}
	stream := ai.NewAssistantMessageEventStream()
	letters := []rune(reply)
	split := len(letters) / 2
	for _, part := range [][]rune{letters[:split], letters[split:]} {
		stream.Push(ai.AssistantMessageEvent{Type: ai.EventTextDelta, Delta: string(part)})
	}
	message := &ai.AssistantMessage{
		Content:    ai.ContentList{ai.TextContent{Text: reply}},
		StopReason: ai.StopStop,
	}
	stream.Push(ai.AssistantMessageEvent{Type: ai.EventDone, Message: message})
	stream.End()
	return stream
}
