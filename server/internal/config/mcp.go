package config

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type MCP struct {
	Servers []MCPServer `yaml:"servers"`
}

type MCPServer struct {
	ID          string         `yaml:"id"`
	URL         string         `yaml:"url"`
	BearerToken string         `yaml:"bearer_token"`
	EnvKey      string         `yaml:"env_key"`
	Timeout     *time.Duration `yaml:"timeout"`
}

func (s MCPServer) RequestTimeout() time.Duration {
	if s.Timeout == nil {
		return 30 * time.Second
	}
	return *s.Timeout
}

// Match the shared Rust tool namespace and Streamable HTTP transport.
var serverID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,24}$`)

func validMCPEndpoint(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") ||
		u.User != nil || strings.Contains(raw, "#") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		return err == nil && n != 0
	}
	return true
}

func (m *MCP) resolve(credential func(string, string) string) error {
	seen := make(map[string]bool)
	for i := range m.Servers {
		s := &m.Servers[i]
		if !serverID.MatchString(s.ID) || strings.Contains(s.ID, "__") || seen[s.ID] {
			return fmt.Errorf("mcp.servers[%d].id must be valid and unique", i)
		}
		seen[s.ID] = true
		if !validMCPEndpoint(s.URL) {
			return fmt.Errorf("mcp.servers[%d].url must be an HTTP(S) endpoint", i)
		}
		if d := s.RequestTimeout(); d <= 0 || d%time.Millisecond != 0 {
			return fmt.Errorf("mcp.servers[%d].timeout must be positive whole milliseconds", i)
		}
		if s.EnvKey != "" {
			s.BearerToken = credential(s.EnvKey, s.BearerToken)
			if s.BearerToken == "" {
				return fmt.Errorf("mcp.servers[%d].env_key did not provide a bearer token", i)
			}
		}
		if strings.IndexFunc(s.BearerToken, func(r rune) bool { return r < '!' || r > '~' }) >= 0 {
			return fmt.Errorf("mcp.servers[%d] has an invalid bearer token", i)
		}
	}
	return nil
}
