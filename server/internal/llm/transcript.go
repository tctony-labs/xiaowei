package llm

import (
	"encoding/json"
	"errors"
	"net/url"
	"slices"

	"github.com/sky-valley/pi/ai"
	"github.com/tctony-labs/xiaowei/server/internal/config"
)

// Use the configured protocol even when the proxy model ID is an alias.
// Keep the model-visible declarations separate from the active execution set.
func prepareTranscript(cfg config.LLM, model *ai.Model, req *ai.Context,
	opts *ai.SimpleStreamOptions) {
	incremental := cfg.API == config.Responses || cfg.API == config.Messages
	if cfg.Compat.IncrementalTools != nil {
		incremental = *cfg.Compat.IncrementalTools
	}
	u, _ := url.Parse(cfg.BaseURL)
	allow := cfg.API == config.Responses && incremental ||
		cfg.API == config.ChatCompletions && u != nil && u.Hostname() == "api.openai.com"
	if cfg.Compat.AllowedTools != nil {
		allow = *cfg.Compat.AllowedTools
	}

	if cfg.API == config.ChatCompletions || cfg.API == config.Responses {
		active := ai.GetCurrentTools(req.Messages)
		// Keep the original definitions, including their ordering, for the cache.
		// Responses still needs Pi's unavailability notice in the conversation.
		retained := slices.Clone(req.Messages)
		for i, msg := range retained {
			if s, ok := msg.(ai.SystemMessage); ok && len(s.ToolsRemoved) > 0 {
				s.ToolsRemoved = nil
				retained[i] = s
			}
		}
		if len(ai.GetCurrentTools(retained)) > len(active) {
			if allow {
				if cfg.API == config.ChatCompletions || !incremental {
					req.Messages = retained
				}
				opts.OnPayload = func(payload any, _ *ai.Model) (any, error) {
					body, ok := payload.(map[string]any)
					if !ok {
						return nil, errors.New("invalid tool selection payload")
					}
					body["tool_choice"] = allowedTools(cfg.API, active)
					return body, nil
				}
			} else {
				incremental = false
			}
		}
	}
	if incremental {
		switch cfg.API {
		case config.Responses:
			model.Compat = json.RawMessage(
				`{"supportsMidConvoSystemMessages":true,"supportsAdditionalTools":true}`,
			)
		case config.Messages:
			model.Compat = json.RawMessage(
				`{"supportsMidConvoSystemMessages":true,"supportsMidConvoToolChanges":true}`,
			)
		}
	}
}

func allowedTools(api string, active []ai.Tool) any {
	if len(active) == 0 {
		return "none"
	}
	tools := make([]map[string]any, 0, len(active))
	for _, t := range active {
		if api == config.ChatCompletions {
			tools = append(tools, map[string]any{
				"type": "function", "function": map[string]string{"name": t.Name},
			})
		} else {
			tools = append(tools, map[string]any{"type": "function", "name": t.Name})
		}
	}
	selection := map[string]any{"tools": tools, "mode": "auto"}
	if api == config.ChatCompletions {
		return map[string]any{"type": "allowed_tools", "allowed_tools": selection}
	}
	selection["type"] = "allowed_tools"
	return selection
}
