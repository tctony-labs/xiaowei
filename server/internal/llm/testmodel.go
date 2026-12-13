package llm

import (
	"context"
	"iter"
	"strings"

	sdk "github.com/pkieltyka/go-llm"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
)

const TestModelRef = "test-text"

// TestModel has no memory. A follow-up can only use history supplied by the Agent.
func TestModel() Model {
	info := &pb.ModelInfo{
		ModelRef: TestModelRef, ProviderName: "test", Name: "Test Text",
		Input:         []pb.ModelInput{pb.ModelInput_MODEL_INPUT_TEXT},
		ContextWindow: 65536, MaxTokens: 4096,
	}
	return textModel("test", info, testStream)
}

func testStream(_ context.Context, req *sdk.Request) iter.Seq2[sdk.Event, error] {
	var input, previous string
	for _, msg := range req.Messages {
		text := msg.Parts[0].(sdk.TextPart).Text
		if msg.Role == sdk.RoleUser {
			input = text
		} else {
			previous = text
		}
	}
	const ending = "。祝你今天愉快！"
	reply := "收到你的消息：" + input + ending
	if input == "再短一点" && previous != "" {
		reply = strings.TrimSuffix(previous, ending)
	}
	return func(yield func(sdk.Event, error) bool) {
		letters := []rune(reply)
		split := len(letters) / 2
		for _, part := range [][]rune{letters[:split], letters[split:]} {
			if !yield(sdk.TextDelta{Text: string(part)}, nil) {
				return
			}
		}
		yield(sdk.MessageEnd{StopReason: sdk.StopReasonEndTurn}, nil)
	}
}
