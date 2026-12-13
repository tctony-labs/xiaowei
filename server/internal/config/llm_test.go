package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const modelYAML = `llm:
  api: openai-completions
  base_url: https://example.org/v1
  env_key: XIAOWEI_FIXTURE_KEY
  model_id: fixture
  model_ref: default
  context_window: 8192
  max_tokens: 1024
`

func TestModelConfiguration(t *testing.T) {
	cleanOverrides(t)
	path := configFile(t, validYAML+modelYAML)
	dotenv := filepath.Join(filepath.Dir(path), ".env")
	if err := os.WriteFile(dotenv, []byte("XIAOWEI_FIXTURE_KEY=file\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(path)
	if err != nil || cfg.LLM.APIKey != "file" {
		t.Fatal("expected key from .env", err)
	}
	t.Setenv("XIAOWEI_FIXTURE_KEY", "private")
	for _, api := range []string{
		"openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai",
	} {
		yaml := strings.Replace(modelYAML, "openai-completions", api, 1)
		cfg, err := Load(configFile(t, validYAML+yaml))
		if err != nil || cfg.LLM.APIKey != "private" || cfg.LLM.API != api {
			t.Fatal("wrong model or env precedence", api, err)
		}
	}
	for _, invalid := range []string{
		"api: other", "base_url: relative", "base_url: https://user:private@example.org/v1",
		"base_url: https://example.org/?key=private", "model_id: ''", "model_ref: ''",
		"max_tokens: 0", "max_tokens: 9999", "context_window: -1", "env_key: ''",
	} {
		field, _, _ := strings.Cut(invalid, ":")
		lines := strings.Split(modelYAML, "\n")
		for i, line := range lines {
			if strings.HasPrefix(line, "  "+field+":") {
				lines[i] = "  " + invalid
			}
		}
		_, err := Load(configFile(t, validYAML+strings.Join(lines, "\n")))
		if err == nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("expected safe config error for %s", field)
		}
	}
	t.Setenv("XIAOWEI_FIXTURE_KEY", "")
	if _, err := Load(path); err == nil {
		t.Fatal("missing key must not fall back to another provider")
	}
}
