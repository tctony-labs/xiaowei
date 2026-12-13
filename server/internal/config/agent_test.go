package config

import "testing"

func TestOptionalAgentSocket(t *testing.T) {
	cleanOverrides(t)
	path := configFile(t, validYAML)
	cfg, err := Load(path)
	if err != nil || cfg.Server.AgentSocket != "" {
		t.Fatal("agent must be opt-in", err)
	}
	t.Setenv("XIAOWEI_SERVER__AGENT_SOCKET", "relative.sock")
	if _, err = Load(path); err == nil {
		t.Fatal("accepted a relative socket path")
	}
	t.Setenv("XIAOWEI_SERVER__AGENT_SOCKET", "/run/xiaowei/gateway.sock")
	cfg, err = Load(path)
	if err != nil || cfg.Server.AgentSocket != "/run/xiaowei/gateway.sock" {
		t.Fatal("socket override not applied", err)
	}
}
