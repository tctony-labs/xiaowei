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

type LLM struct {
	API           string `yaml:"api"`
	BaseURL       string `yaml:"base_url"`
	EnvKey        string `yaml:"env_key"`
	APIKey        string `yaml:"-"`
	ModelID       string `yaml:"model_id"`
	ModelRef      string `yaml:"model_ref"`
	ContextWindow int32  `yaml:"context_window"`
	MaxTokens     int32  `yaml:"max_tokens"`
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
		return errors.New("llm.env_key must name a nonempty environment variable")
	}
	if strings.TrimSpace(m.ModelID) == "" || strings.TrimSpace(m.ModelRef) == "" {
		return errors.New("llm.model_id and llm.model_ref are required")
	}
	if m.MaxTokens <= 0 || m.MaxTokens > m.ContextWindow {
		return errors.New("llm.max_tokens must be positive and within llm.context_window")
	}
	return nil
}
