package llm

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strings"

	"github.com/sky-valley/pi/ai"
	_ "github.com/sky-valley/pi/ai/providers"
	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/llm"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
)

const DefaultModelRef = "default"

type chatStream func(
	context.Context, *ai.Context, *ai.SimpleStreamOptions,
) *ai.AssistantMessageEventStream

func NewModel(_ context.Context, cfg *config.LLM) (Model, error) {
	if cfg == nil {
		slog.Warn("llm is not configured, using built-in fake model without upstream requests")
		return TestModel(), nil
	}
	base := strings.TrimRight(cfg.BaseURL, "/")
	switch cfg.API {
	case config.ChatCompletions, config.Responses:
	case config.Messages:
		base = strings.TrimSuffix(base, "/v1")
	case config.Gemini:
		base = strings.TrimSuffix(strings.TrimSuffix(base, "/v1"), "/v1beta") + "/v1beta"
	default:
		return Model{}, errors.New("unsupported API")
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	build := func(ref, id string) Model {
		info := &pb.ModelInfo{
			ModelRef: ref, ProviderName: cfg.API, Name: id,
			Input:         []pb.ModelInput{pb.ModelInput_MODEL_INPUT_TEXT},
			ContextWindow: float64(cfg.ContextWindow), MaxTokens: float64(cfg.MaxTokens),
		}
		return textModel(cfg.API, info, func(ctx context.Context, req *ai.Context,
			opts *ai.SimpleStreamOptions) *ai.AssistantMessageEventStream {
			model := ai.Model{ID: id, Name: id, Provider: cfg.API, Api: ai.Api(cfg.API), BaseURL: base,
				Input: []string{"text"}, ContextWindow: int(info.ContextWindow), MaxTokens: int(info.MaxTokens)}
			opts.APIKey = cfg.APIKey
			opts.HTTPClient = client
			opts.CacheRetention = ai.CacheShort
			prepareTranscript(*cfg, &model, req, opts)
			return ai.StreamSimple(ctx, &model, *req, opts)
		})
	}
	model := build(DefaultModelRef, cfg.ModelID)
	if cfg.AuxiliaryModelID != "" {
		auxiliary := build("auxiliary", cfg.AuxiliaryModelID)
		model.Auxiliary = &auxiliary
	}
	slog.Info("Agent model initialized", "api", cfg.API, "model_ref", DefaultModelRef,
		"auxiliary", model.Auxiliary != nil)
	return model, nil
}

func textModel(api string, info *pb.ModelInfo, stream chatStream) Model {
	generate := func(ctx context.Context, grant Grant, in *pb.GenerateRequest) (gw.Source, error) {
		request, err := textRequest(info, in)
		if err != nil {
			return nil, err
		}
		limit := int(info.MaxTokens)
		if in.MaxTokens != nil {
			limit = int(in.GetMaxTokens())
		}
		opts := &ai.SimpleStreamOptions{}
		opts.MaxTokens = &limit
		opts.Temperature = in.Temperature
		// Keep an opaque cache key across turns. Isolated generations omit the session.
		if id := in.GetOptions().GetSessionId(); id != "" && id == grant.SessionID {
			key := sha256.Sum256([]byte(id))
			opts.SessionID = hex.EncodeToString(key[:])
		}
		return source(ctx, api, info, stream, request, opts), nil
	}
	return Model{Info: info, Generate: generate}
}

func textRequest(info *pb.ModelInfo, in *pb.GenerateRequest) (*ai.Context, error) {
	limit := int(info.MaxTokens)
	if in.MaxTokens != nil {
		limit = int(*in.MaxTokens)
	}
	temp := in.GetTemperature()
	if limit < 1 || limit > int(info.MaxTokens) || math.IsNaN(temp) || temp < 0 || temp > 2 {
		return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid generation limits"}
	}
	invalid := &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid conversation"}
	req := &ai.Context{}
	if in.UserText != "" {
		if len(in.Messages) > 0 {
			return nil, invalid
		}
		req.Messages = []ai.Message{ai.NewUserText(in.UserText, 0)}
	}
	if in.SystemPrompt != "" || len(in.Tools) > 0 {
		initial := ai.NewSystemText(in.SystemPrompt, 0)
		if !addTools(&initial, in.Tools) {
			return nil, invalid
		}
		req.Messages = append([]ai.Message{initial}, req.Messages...)
	}
	baseline := false
	haveInput := in.UserText != ""
	var pending []ai.Message
	flush := func() {
		req.Messages = append(req.Messages, pending...)
		pending = nil
	}
	for i, msg := range in.Messages {
		switch m := msg.Message.(type) {
		case *pb.ChatMessage_SystemContext:
			u := m.SystemContext
			if u == nil || u.Baseline != (i == 0) || (!u.Baseline && !baseline) ||
				in.SystemPrompt != "" || len(in.Tools) != 0 {
				return nil, invalid
			}
			var change ai.SystemMessage
			for _, name := range u.InstructionsRemoved {
				change.Sections.Set(name, nil)
			}
			for _, section := range u.Instructions {
				change.Sections.Set(section.Name, &section.Content)
			}
			for _, name := range u.ToolsRemoved {
				change.ToolsRemoved = append(change.ToolsRemoved, ai.ToolReference{Name: name})
			}
			if !addTools(&change, u.ToolsAdded) {
				return nil, invalid
			}
			if u.Baseline {
				baseline = true
				req.Messages = append(req.Messages, change)
			} else {
				pending = append(pending, change)
			}
		case *pb.ChatMessage_User:
			text, ok := plain(m.User.Content)
			if !ok {
				return nil, invalid
			}
			req.Messages = append(req.Messages, ai.NewUserText(text, m.User.TimestampMs))
			haveInput = true
			flush()
		case *pb.ChatMessage_Assistant:
			flush()
			if !appendAssistant(req, m.Assistant, info) {
				return nil, invalid
			}
		case *pb.ChatMessage_ToolResult:
			if !appendResult(req, m.ToolResult) {
				return nil, invalid
			}
			// A system update must follow the entire batch of parallel results.
			if i+1 == len(in.Messages) || in.Messages[i+1].GetToolResult() == nil {
				flush()
			}
		default:
			return nil, invalid
		}
	}
	flush()
	if !haveInput {
		return nil, invalid
	}
	return req, nil
}

func addTools(msg *ai.SystemMessage, defs []*pb.ToolDefinition) bool {
	for _, def := range defs {
		var schema ai.Schema
		if def.GetName() == "" || !jsonObject(def.ParametersJson) ||
			json.Unmarshal([]byte(def.ParametersJson), &schema) != nil {
			return false
		}
		msg.ToolsAdded = append(msg.ToolsAdded, ai.Tool{
			Name: def.Name, Description: def.Description, Parameters: &schema,
		})
	}
	return true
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
