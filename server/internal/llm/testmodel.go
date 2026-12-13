package llm

import (
	"context"
	"io"
	"strings"
	"time"

	llm "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
)

func textBlock(text string) *llm.ContentBlock {
	return &llm.ContentBlock{Content: &llm.ContentBlock_Text{Text: &llm.TextContent{Text: text}}}
}

func plain(blocks []*llm.ContentBlock) string {
	var text strings.Builder
	for _, block := range blocks {
		text.WriteString(block.GetText().GetText())
	}
	return text.String()
}

// TestModel has no memory. A follow-up can only use history supplied by the Agent.
func TestModel(_ context.Context, _ Grant, request *llm.GenerateRequest) (gw.Source, error) {
	var input, previous string
	for _, message := range request.Messages {
		if user := message.GetUser(); user != nil {
			input = plain(user.Content)
		}
		if answer := message.GetAssistant(); answer != nil {
			previous = plain(answer.Content)
		}
	}
	if input == "" {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "missing user message"}
	}
	const ending = "。祝你今天愉快！"
	reply := "收到你的消息：" + input + ending
	if input == "再短一点" && previous != "" {
		reply = strings.TrimSuffix(previous, ending)
	}

	reason := llm.FinishReason_FINISH_REASON_STOP
	full := textBlock(reply)
	usage := &llm.TokenUsage{}
	final := &llm.AssistantMessage{
		Content: []*llm.ContentBlock{full},
		Api:     "test", Provider: "test", ModelId: ModelRef,
		TimestampMs: time.Now().UnixMilli(), Usage: usage, StopReason: reason,
	}
	letters := []rune(reply)
	split := len(letters) / 2
	events := []*llm.GenerateEvent{
		{Event: &llm.GenerateEvent_Started{Started: &emptypb.Empty{}}},
		{Event: &llm.GenerateEvent_BlockStarted{
			BlockStarted: &llm.ContentBlockEvent{Block: textBlock("")},
		}},
		{Event: &llm.GenerateEvent_TextDelta{
			TextDelta: &llm.TextDelta{Text: string(letters[:split])},
		}},
		{Event: &llm.GenerateEvent_TextDelta{
			TextDelta: &llm.TextDelta{Text: string(letters[split:])},
		}},
		{Event: &llm.GenerateEvent_BlockFinished{
			BlockFinished: &llm.ContentBlockEvent{Block: full},
		}},
		{Event: &llm.GenerateEvent_Usage{Usage: usage}},
		{Event: &llm.GenerateEvent_Finished{
			Finished: &llm.GenerationFinished{Reason: reason, Message: final},
		}},
	}
	return func(context.Context) ([]byte, error) {
		if len(events) == 0 {
			return nil, io.EOF
		}
		event := events[0]
		events = events[1:]
		return proto.Marshal(event)
	}, nil
}
