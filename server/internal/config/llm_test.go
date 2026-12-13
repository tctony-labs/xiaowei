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
		"base_url: https://example.org/?key=private", "model_id: ''",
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

func TestAuxiliaryModelConfiguration(t *testing.T) {
	cleanOverrides(t)
	t.Setenv("XIAOWEI_FIXTURE_KEY", "private")
	path := configFile(t, validYAML+modelYAML+"  auxiliary_model_id: terra\n")
	check := func(want string) {
		t.Helper()
		cfg, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.LLM.ModelID != "fixture" || cfg.LLM.AuxiliaryModelID != want {
			t.Fatal("incorrect primary or auxiliary model")
		}
	}
	check("terra")
	t.Setenv("XIAOWEI_LLM__AUXILIARY_MODEL_ID", "other")
	check("other")
	t.Setenv("XIAOWEI_LLM__AUXILIARY_MODEL_ID", "   ")
	if _, err := Load(path); err == nil {
		t.Fatal("accepted a whitespace-only auxiliary model")
	}
}

func TestModelKeyAndPathOverrides(t *testing.T) {
	cleanOverrides(t)
	inline := strings.Replace(modelYAML, "env_key: XIAOWEI_FIXTURE_KEY", "api_key: inline", 1)
	path := configFile(t, validYAML+inline)
	check := func(key string) {
		t.Helper()
		cfg, err := Load(path)
		if err != nil || cfg.LLM == nil || cfg.LLM.APIKey != key {
			t.Fatal("wrong model credential", err)
		}
	}
	check("inline")
	t.Setenv("XIAOWEI_LLM__API_KEY", "direct")
	check("direct")
	t.Setenv("XIAOWEI_LLM__ENV_KEY", "XIAOWEI_FIXTURE_KEY")
	t.Setenv("XIAOWEI_FIXTURE_KEY", "indirect")
	check("indirect")
	t.Setenv("XIAOWEI_FIXTURE_KEY", "")
	check("direct")
	cfg, err := Load(configFile(t, validYAML+inline+"  model_ref: custom\n"))
	if err != nil || cfg.LLM.ModelID != "fixture" {
		t.Fatal("obsolete model_ref changed the configured model", err)
	}
}

func TestOptionalModelFromEnvironment(t *testing.T) {
	cleanOverrides(t)
	path := configFile(t, validYAML)
	t.Setenv("XIAOWEI_LLM__API", "openai-responses")
	if _, err := Load(path); err == nil {
		t.Fatal("partial model config must not select the test model")
	}
	t.Setenv("XIAOWEI_LLM__BASE_URL", "https://example.org/v1")
	t.Setenv("XIAOWEI_LLM__API_KEY", "private")
	t.Setenv("XIAOWEI_LLM__MODEL_ID", "fixture")
	t.Setenv("XIAOWEI_LLM__CONTEXT_WINDOW", "8192")
	t.Setenv("XIAOWEI_LLM__MAX_TOKENS", "512")
	cfg, err := Load(path)
	if err != nil || cfg.LLM == nil || cfg.LLM.MaxTokens != 512 || cfg.LLM.ModelID != "fixture" {
		t.Fatal("model overrides not applied", err)
	}
	t.Setenv("XIAOWEI_LLM__MAX_TOKENS", "4294967297")
	if _, err := Load(path); err == nil {
		t.Fatal("accepted overflowing int32")
	}
}

func TestToolCompatibilityOverrides(t *testing.T) {
	cleanOverrides(t)
	t.Setenv("XIAOWEI_FIXTURE_KEY", "test")
	path := configFile(t, validYAML+modelYAML+"  compat:\n    incremental_tools: false\n")
	t.Setenv("XIAOWEI_LLM__COMPAT__ALLOWED_TOOLS", "true")
	cfg, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	c := cfg.LLM.Compat
	if c.IncrementalTools == nil || *c.IncrementalTools || c.AllowedTools == nil || !*c.AllowedTools {
		t.Fatal("tool overrides not applied")
	}
	t.Setenv("XIAOWEI_LLM__COMPAT__ALLOWED_TOOLS", "unknown")
	if _, err := Load(path); err == nil {
		t.Fatal("accepted invalid override")
	}
}
