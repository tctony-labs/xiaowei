package config

import (
	"errors"
	"net/url"
	"strings"
)

const (
	ChatCompletions = "openai-completions"
	Responses       = "openai-responses"
	Messages        = "anthropic-messages"
	Gemini          = "google-generative-ai"
)

type ModelCompat struct {
	IncrementalTools *bool `yaml:"incremental_tools"`
	AllowedTools     *bool `yaml:"allowed_tools"`
}

type LLM struct {
	Compat           ModelCompat `yaml:"compat"`
	API              string      `yaml:"api"`
	BaseURL          string      `yaml:"base_url"`
	EnvKey           string      `yaml:"env_key"`
	APIKey           string      `yaml:"api_key"`
	ModelID          string      `yaml:"model_id"`
	AuxiliaryModelID string      `yaml:"auxiliary_model_id"`
	ContextWindow    int32       `yaml:"context_window"`
	MaxTokens        int32       `yaml:"max_tokens"`
}

func (m *LLM) validate() error {
	switch m.API {
	case ChatCompletions, Responses, Messages, Gemini:
	default:
		return errors.New("unsupported llm.api")
	}
	u, err := url.Parse(m.BaseURL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		(u.Scheme != "https" && u.Scheme != "http") {
		return errors.New("llm.base_url must be HTTP(S) without credentials, query or fragment")
	}
	if strings.TrimSpace(m.APIKey) == "" {
		return errors.New("llm requires api_key or a nonempty key via env_key")
	}
	if strings.TrimSpace(m.ModelID) == "" {
		return errors.New("llm.model_id is required")
	}
	if m.AuxiliaryModelID != "" && strings.TrimSpace(m.AuxiliaryModelID) == "" {
		return errors.New("llm.auxiliary_model_id cannot be whitespace")
	}
	if m.MaxTokens <= 0 || m.MaxTokens > m.ContextWindow {
		return errors.New("llm.max_tokens must be positive and within llm.context_window")
	}
	return nil
}
