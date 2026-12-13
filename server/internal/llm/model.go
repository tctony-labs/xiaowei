package llm

import (
	"context"
	"errors"
	"iter"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"strings"

	sdk "github.com/pkieltyka/go-llm"
	"github.com/pkieltyka/go-llm/providers/anthropic"
	"github.com/pkieltyka/go-llm/providers/chatcompletions"
	"github.com/pkieltyka/go-llm/providers/openai"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
)

const DefaultModelRef = "default"

type chatStream func(context.Context, *sdk.Request) iter.Seq2[sdk.Event, error]

func NewModel(ctx context.Context, cfg *config.LLM) (Model, error) {
	if cfg == nil {
		slog.Warn("llm is not configured, using built-in fake model without upstream requests")
		return TestModel(), nil
	}
	stream, err := newStream(ctx, *cfg)
	if err != nil {
		return Model{}, errors.New("cannot initialize model provider")
	}
	slog.Info("Agent model initialized", "api", cfg.API, "model_ref", DefaultModelRef)
	return textModel(cfg.API, &pb.ModelInfo{
		ModelRef: DefaultModelRef, ProviderName: cfg.API, Name: cfg.ModelID,
		Input:         []pb.ModelInput{pb.ModelInput_MODEL_INPUT_TEXT},
		ContextWindow: float64(cfg.ContextWindow), MaxTokens: float64(cfg.MaxTokens),
	}, stream), nil
}

func newStream(ctx context.Context, cfg config.LLM) (chatStream, error) {
	base := strings.TrimRight(cfg.BaseURL, "/")
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	var provider sdk.Provider
	var err error
	switch cfg.API {
	case config.ChatCompletions:
		provider, err = chatcompletions.New(base, chatcompletions.WithAPIKey(cfg.APIKey),
			chatcompletions.WithMaxRetries(0), chatcompletions.WithHTTPClient(client))
	case config.Responses:
		provider, err = openai.New(openai.WithBaseURL(base), openai.WithAPIKey(cfg.APIKey),
			openai.WithMaxRetries(0), openai.WithHTTPClient(client))
	case config.Messages:
		// The Anthropic SDK appends /v1/messages itself.
		provider, err = anthropic.New(anthropic.WithBaseURL(strings.TrimSuffix(base, "/v1")),
			anthropic.WithAPIKey(cfg.APIKey), anthropic.WithMaxRetries(0),
			anthropic.WithHTTPClient(client))
	case config.Gemini:
		return geminiStream(ctx, client, base, cfg.APIKey)
	default:
		return nil, errors.New("unsupported API")
	}
	if err != nil {
		return nil, err
	}
	return provider.ChatStream, nil
}

func textModel(api string, info *pb.ModelInfo, stream chatStream) Model {
	generate := func(ctx context.Context, _ Grant, in *pb.GenerateRequest) (gw.Source, error) {
		request, err := textRequest(info, in)
		if err != nil {
			return nil, err
		}
		return source(ctx, api, info, stream, request), nil
	}
	return Model{Info: info, Generate: generate}
}

func textRequest(info *pb.ModelInfo, in *pb.GenerateRequest) (*sdk.Request, error) {
	limit := int(info.MaxTokens)
	if in.MaxTokens != nil {
		limit = int(*in.MaxTokens)
	}
	temp := in.GetTemperature()
	if limit < 1 || limit > int(info.MaxTokens) || math.IsNaN(temp) || temp < 0 || temp > 2 {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid generation limits"}
	}
	req := &sdk.Request{Model: info.Name, MaxTokens: limit, Temperature: in.Temperature}
	if in.UserText != "" && len(in.Messages) == 0 {
		req.System = in.SystemPrompt
		req.Messages = []sdk.Message{sdk.UserText(in.UserText)}
		return req, nil
	}
	invalid := &gw.Error{Code: "INVALID_ARGUMENT", Message: "expected text conversation"}
	if in.UserText != "" || len(in.Messages) == 0 {
		return nil, invalid
	}

	// Replay ordered harness updates to reconstruct the current system instructions.
	var instructions []*pb.SystemInstruction
	baseline := false
	for _, msg := range in.Messages {
		switch m := msg.Message.(type) {
		case *pb.ChatMessage_SystemContext:
			update := m.SystemContext
			if baseline == update.Baseline || in.SystemPrompt != "" ||
				len(update.ToolsAdded) > 0 || len(update.ToolsRemoved) > 0 {
				return nil, invalid
			}
			baseline = true
			instructions = slices.DeleteFunc(instructions, func(i *pb.SystemInstruction) bool {
				return slices.Contains(update.InstructionsRemoved, i.Name)
			})
			for _, item := range update.Instructions {
				i := slices.IndexFunc(instructions, func(old *pb.SystemInstruction) bool {
					return item.Name == old.Name
				})
				if i < 0 {
					instructions = append(instructions, item)
				} else {
					instructions[i] = item
				}
			}
		case *pb.ChatMessage_User:
			text, ok := plain(m.User.Content)
			if !ok {
				return nil, invalid
			}
			req.Messages = append(req.Messages, sdk.UserText(text))
		case *pb.ChatMessage_Assistant:
			text, ok := plain(m.Assistant.Content)
			if !ok {
				return nil, invalid
			}
			req.Messages = append(req.Messages, sdk.AssistantText(text))
		default:
			return nil, invalid
		}
	}
	if len(req.Messages) == 0 {
		return nil, invalid
	}
	req.System = in.SystemPrompt
	if baseline {
		var parts []string
		for _, item := range instructions {
			parts = append(parts, item.Content)
		}
		req.System = strings.Join(parts, "\n\n")
	}
	return req, nil
}

func plain(blocks []*pb.ContentBlock) (string, bool) {
	var text strings.Builder
	for _, block := range blocks {
		if block.GetText() == nil {
			return "", false
		}
		text.WriteString(block.GetText().Text)
	}
	return text.String(), text.Len() > 0
}
