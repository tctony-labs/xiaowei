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
			slog.Info("Model generation completed", "api", api, "model_ref", info.ModelRef,
				"duration", time.Since(start))
			return
		}
		if ctx.Err() != nil {
			slog.Info("Model generation cancelled", "api", api, "model_ref", info.ModelRef,
				"duration", time.Since(start))
			return
		}
		var provider *sdk.ProviderError
		status := 0
		if errors.As(err, &provider) {
			status = provider.HTTPStatus
		}
		slog.Warn("Model generation failed", "api", api, "model_ref", info.ModelRef,
			"status", status, "duration", time.Since(start))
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
	var tools sdk.Collector
	var started, ended, argumentBytes int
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
			if text.Len()+argumentBytes+len(e.Text) > 1<<20 {
				return errors.New("assistant message exceeds limit")
			}
			text.WriteString(e.Text)
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_TextDelta{
				TextDelta: &pb.TextDelta{Text: e.Text},
			}}) {
				return ctx.Err()
			}
		case sdk.ToolCallStart, sdk.ToolCallDelta, sdk.ToolCallEnd, sdk.ToolCallIDChanged:
			if len(request.Tools) == 0 {
				return errors.New("unsolicited tool call")
			}
			switch part := event.(type) {
			case sdk.ToolCallStart:
				started++
			case sdk.ToolCallEnd:
				ended++
			case sdk.ToolCallDelta:
				argumentBytes += len(part.ArgsFragment)
				if argumentBytes+text.Len() > 1<<20 {
					return errors.New("assistant message exceeds limit")
				}
			}
			if err := tools.Add(event); err != nil {
				return err
			}
		case sdk.MessageEnd:
			response, err := tools.Finish(nil)
			if err != nil || started != ended {
				return errors.New("incomplete tool calls")
			}
			calls := response.ToolCalls()
			toolUse := e.StopReason == sdk.StopReasonToolUse
			if len(calls) != started || (len(calls) > 0) != toolUse {
				return errors.New("inconsistent tool completion")
			}
			if text.Len() == 0 && len(calls) == 0 {
				return errors.New("empty reply")
			}
			reason := pb.FinishReason_FINISH_REASON_STOP
			switch e.StopReason {
			case sdk.StopReasonEndTurn, sdk.StopReasonStopSequence:
			case sdk.StopReasonMaxTokens:
				reason = pb.FinishReason_FINISH_REASON_LENGTH
			case sdk.StopReasonToolUse:
				reason = pb.FinishReason_FINISH_REASON_TOOL_USE
			default:
				return errors.New("unexpected stop reason")
			}
			usage := tokenUsage(e.Usage)
			var blocks []*pb.ContentBlock
			if text.Len() > 0 {
				block := textBlock(text.String())
				if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockFinished{
					BlockFinished: &pb.ContentBlockEvent{Block: block},
				}}) {
					return ctx.Err()
				}
				blocks = append(blocks, block)
			}
			signatures, _ := e.Raw.(geminiSignatures)
			blocks, err = emitToolCalls(calls, signatures, blocks, emit)
			if err != nil {
				return err
			}
			message := &pb.AssistantMessage{
				Content: blocks, Api: api, Provider: info.ProviderName,
				ModelId: request.Model, TimestampMs: time.Now().UnixMilli(),
				Usage: usage, StopReason: reason,
			}
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Usage{Usage: usage}}) {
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
