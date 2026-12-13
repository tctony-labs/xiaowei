package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const mcpYAML = `mcp:
  servers:
    - id: house
      url: https://example.org/mcp
      env_key: MCP_FIXTURE_TOKEN
      timeout: 5s
    - id: public
      url: http://localhost:4000/mcp
`

func TestSharedMCPServers(t *testing.T) {
	cleanOverrides(t)
	t.Setenv("MCP_FIXTURE_TOKEN", "")
	if err := os.Unsetenv("MCP_FIXTURE_TOKEN"); err != nil {
		t.Fatal(err)
	}
	path := configFile(t, validYAML+mcpYAML)
	dotenv := filepath.Join(filepath.Dir(path), ".env")
	if err := os.WriteFile(dotenv, []byte("MCP_FIXTURE_TOKEN=file\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"file", "process"} {
		if token == "process" {
			t.Setenv("MCP_FIXTURE_TOKEN", token)
		}
		cfg, err := Load(path)
		if err != nil || len(cfg.MCP.Servers) != 2 {
			t.Fatal("expected two shared MCP servers", err)
		}
		a, b := cfg.MCP.Servers[0], cfg.MCP.Servers[1]
		if a.BearerToken != token || a.RequestTimeout() != 5*time.Second ||
			b.BearerToken != "" || b.RequestTimeout() != 30*time.Second {
			t.Fatal("wrong MCP credentials or timeouts")
		}
	}
	t.Setenv("XIAOWEI_MCP__SERVERS__0__URL", "https://example.com")
	if _, err := Load(path); err == nil {
		t.Fatal("array elements must not be configurable via environment path")
	}
}

func TestInvalidMCPConfiguration(t *testing.T) {
	cleanOverrides(t)
	t.Setenv("MCP_FIXTURE_TOKEN", "")
	for _, invalid := range [][2]string{
		{"bearer_token: secret", "env_key: MCP_FIXTURE_TOKEN"},
		{"timeout: 5s", "timeout: 0s"},
		{"timeout: 5s", "timeout: 1ns"},
		{"timeout: 5s", "timeout: 1"},
		{"https://example.org/mcp", "file:///private"},
		{"https://example.org/mcp", "http://secret@localhost"},
		{"https://example.org/mcp", "https://example.org:70000/mcp"},
		{"https://example.org/mcp", "https://example.org/mcp#"},
		{"id: house", "id: bad__id"},
		{"id: house", "id: ''"},
		{"id: house", "id: public"},
		{"bearer_token: secret", "bearer_token: 'secret value'"},
	} {
		base := strings.Replace(mcpYAML, "env_key: MCP_FIXTURE_TOKEN", "bearer_token: secret", 1)
		yaml := strings.Replace(base, invalid[0], invalid[1], 1)
		_, err := Load(configFile(t, validYAML+yaml))
		if err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("expected safe config error for %s", invalid[1])
		}
	}
}
