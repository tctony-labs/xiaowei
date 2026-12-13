package llm

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"time"

	"github.com/sky-valley/pi/ai"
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
	stream chatStream, request *ai.Context, opts *ai.SimpleStreamOptions) gw.Source {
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
		status := 0
		opts.OnResponse = func(response ai.ProviderResponse, _ *ai.Model) error {
			status = response.Status
			return nil
		}
		err := generate(ctx, api, info, stream, request, opts, emit)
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
	request *ai.Context, opts *ai.SimpleStreamOptions, emit func(*pb.GenerateEvent) bool) error {
	if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_Started{Started: &emptypb.Empty{}}}) {
		return ctx.Err()
	}
	var text strings.Builder
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	active := make(map[string]bool)
	for _, tool := range ai.GetCurrentTools(request.Messages) {
		active[tool.Name] = true
	}
	var argumentBytes int
	for e := range stream(ctx, request, opts).Events() {
		switch e.Type {
		case ai.EventError:
			return errors.New("provider error")
		case ai.EventTextDelta:
			if e.Delta == "" {
				continue
			}
			if text.Len() == 0 && !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_BlockStarted{
				BlockStarted: &pb.ContentBlockEvent{Block: textBlock("")},
			}}) {
				return ctx.Err()
			}
			if text.Len()+argumentBytes+len(e.Delta) > 1<<20 {
				return errors.New("assistant message exceeds limit")
			}
			text.WriteString(e.Delta)
			if !emit(&pb.GenerateEvent{Event: &pb.GenerateEvent_TextDelta{
				TextDelta: &pb.TextDelta{Text: e.Delta},
			}}) {
				return ctx.Err()
			}
		case ai.EventToolCallDelta:
			argumentBytes += len(e.Delta)
			if argumentBytes+text.Len() > 1<<20 {
				return errors.New("assistant message exceeds limit")
			}
		case ai.EventDone:
			if e.Message == nil {
				return errors.New("missing assistant message")
			}
			var calls []ai.ToolCall
			for _, part := range e.Message.Content {
				if call, ok := part.(ai.ToolCall); ok {
					if !active[call.Name] || call.ArgumentsError != "" {
						return errors.New("invalid or unavailable tool call")
					}
					calls = append(calls, call)
				}
			}
			if (len(calls) > 0) != (e.Message.StopReason == ai.StopToolUse) {
				return errors.New("inconsistent tool completion")
			}
			if text.Len() == 0 && len(calls) == 0 {
				return errors.New("empty reply")
			}
			reason := pb.FinishReason_FINISH_REASON_STOP
			switch e.Message.StopReason {
			case ai.StopStop:
			case ai.StopLength:
				reason = pb.FinishReason_FINISH_REASON_LENGTH
			case ai.StopToolUse:
				reason = pb.FinishReason_FINISH_REASON_TOOL_USE
			default:
				return errors.New("unexpected stop reason")
			}
			usage := tokenUsage(e.Message.Usage)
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
			var err error
			blocks, err = emitToolCalls(calls, blocks, emit)
			if err != nil {
				return err
			}
			message := &pb.AssistantMessage{
				Content: blocks, Api: api, Provider: info.ProviderName,
				ModelId: info.Name, TimestampMs: time.Now().UnixMilli(),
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
		}
	}
	return errors.New("provider stream ended without completion")
}

func tokenUsage(u ai.Usage) *pb.TokenUsage {
	usage := &pb.TokenUsage{
		Input:      uint64(max(0, u.Input)),
		Output:     uint64(max(0, u.Output)),
		CacheRead:  uint64(max(0, u.CacheRead)),
		CacheWrite: uint64(max(0, u.CacheWrite)),
		Total:      uint64(max(0, u.TotalTokens)),
	}
	if u.Reasoning > 0 {
		usage.Reasoning = proto.Uint64(uint64(u.Reasoning))
	}
	if u.CacheWrite1h > 0 {
		usage.CacheWrite_1H = proto.Uint64(uint64(u.CacheWrite1h))
	}
	return usage
}
