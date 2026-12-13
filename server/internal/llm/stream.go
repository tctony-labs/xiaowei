package llm

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"time"

	sdk "github.com/pkieltyka/go-llm"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
)

func textBlock(text string) *pb.ContentBlock {
	return &pb.ContentBlock{Content: &pb.ContentBlock_Text{Text: &pb.TextContent{Text: text}}}
}

// Keep the iterator in one goroutine. A dropped Gateway stream cancels both the
// provider's HTTP request and any pending send, even between two pulls.
func source(ctx context.Context, api string, info *pb.ModelInfo,
	stream chatStream, request *sdk.Request) gw.Source {
	events := make(chan *pb.GenerateEvent)
	emit := func(e *pb.GenerateEvent) bool {
		select {
		case events <- e:
			return true
		case <-ctx.Done():
			return false
		}
	}
	go func() {
		defer close(events)
		start := time.Now()
		err := generate(ctx, api, info, stream, request, emit)
		if err == nil {
			slog.Info("Model generation completed", "api", api, "duration", time.Since(start))
			return
		}
		if ctx.Err() != nil {
			slog.Info("Model generation cancelled", "api", api, "duration", time.Since(start))
			return
		}
		var provider *sdk.ProviderError
		status := 0
		if errors.As(err, &provider) {
			status = provider.HTTPStatus
		}
		slog.Warn("Model generation failed", "api", api, "status", status,
			"duration", time.Since(start))
		emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Failed{
			Failed: &pb.GenerationFailed{Message: "模型暂时无法回答，请稍后重试"},
		}})
	}()
	return func(ctx context.Context) ([]byte, error) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case event, ok := <-events:
			if !ok {
				return nil, io.EOF
			}
			return proto.Marshal(event)
		}
	}
}

func generate(ctx context.Context, api string, info *pb.ModelInfo, stream chatStream,
	request *sdk.Request, emit func(*pb.GenerateEvent) bool) error {
	if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Started{Started: &emptypb.Empty{}}}) {
		return ctx.Err()
	}
	var text strings.Builder
	for event, err := range stream(ctx, request) {
		if err != nil {
			return err
		}
		switch e := event.(type) {
		case sdk.MessageStart, sdk.ReasoningDelta:
			// Only user-visible text is part of the server conversation.
		case sdk.TextDelta:
			if e.Text == "" {
				continue
			}
			if text.Len() == 0 && !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockStarted{
				BlockStarted: &pb.ContentBlockEvent{Block: textBlock("")},
			}}) {
				return ctx.Err()
			}
			if text.Len()+len(e.Text) > 1<<20 {
				return errors.New("assistant message exceeds limit")
			}
			text.WriteString(e.Text)
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_TextDelta{
				TextDelta: &pb.TextDelta{Text: e.Text},
			}}) {
				return ctx.Err()
			}
		case sdk.MessageEnd:
			if text.Len() == 0 {
				return errors.New("empty reply")
			}
			reason := pb.FinishReason_FINISH_REASON_STOP
			switch e.StopReason {
			case sdk.StopReasonEndTurn, sdk.StopReasonStopSequence:
			case sdk.StopReasonMaxTokens:
				reason = pb.FinishReason_FINISH_REASON_LENGTH
			default:
				return errors.New("unexpected stop reason")
			}
			usage := tokenUsage(e.Usage)
			block := textBlock(text.String())
			message := &pb.AssistantMessage{
				Content: []*pb.ContentBlock{block}, Api: api, Provider: info.ProviderName,
				ModelId: request.Model, TimestampMs: time.Now().UnixMilli(),
				Usage: usage, StopReason: reason,
			}
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockFinished{
				BlockFinished: &pb.ContentBlockEvent{Block: block},
			}}) || !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Usage{Usage: usage}}) {
				return ctx.Err()
			}
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Finished{
				Finished: &pb.GenerationFinished{Reason: reason, Message: message},
			}}) {
				return ctx.Err()
			}
			return nil
		default:
			return errors.New("unexpected tool event")
		}
	}
	return errors.New("provider stream ended without completion")
}

func tokenUsage(u sdk.Usage) *pb.TokenUsage {
	usage := &pb.TokenUsage{
		Input:      uint64(max(0, u.InputTokens)),
		Output:     uint64(max(0, u.OutputTokens)),
		CacheRead:  uint64(max(0, u.CacheReadTokens)),
		CacheWrite: uint64(max(0, u.CacheWriteTokens)),
		Total:      uint64(max(0, u.TotalTokens)),
	}
	if u.ReasoningTokens > 0 {
		usage.Reasoning = proto.Uint64(uint64(u.ReasoningTokens))
	}
	if u.CacheWrite1hTokens > 0 {
		usage.CacheWrite_1H = proto.Uint64(uint64(u.CacheWrite1hTokens))
	}
	return usage
}
