package config

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/joho/godotenv"
	"go.yaml.in/yaml/v3"
)

type Config struct {
	MCP            MCP            `yaml:"mcp"`
	LLM            *LLM           `yaml:"llm"`
	Server         Server         `yaml:"server"`
	Database       Database       `yaml:"database"`
	Auth           Auth           `yaml:"auth"`
	BootstrapAdmin BootstrapAdmin `yaml:"bootstrap_admin"`
}

type BootstrapAdmin struct {
	Email    string `yaml:"email"`
	Password string `yaml:"password"`
}

type RateLimit struct {
	Limit  int           `yaml:"limit"`
	Window time.Duration `yaml:"window"`
}

type ServerRateLimit struct {
	IP RateLimit `yaml:"ip"`
}

type AuthRateLimit struct {
	LoginIP      RateLimit `yaml:"login_ip"`
	LoginEmailIP RateLimit `yaml:"login_email_ip"`
	RefreshIP    RateLimit `yaml:"refresh_ip"`
}

func DefaultServerRateLimit() ServerRateLimit {
	return ServerRateLimit{IP: RateLimit{Limit: 300, Window: time.Minute}}
}

func DefaultAuthRateLimit() AuthRateLimit {
	return AuthRateLimit{
		LoginIP:      RateLimit{Limit: 30, Window: time.Minute},
		LoginEmailIP: RateLimit{Limit: 5, Window: 15 * time.Minute},
		RefreshIP:    RateLimit{Limit: 60, Window: time.Minute},
	}
}

type Auth struct {
	RateLimit       AuthRateLimit `yaml:"rate_limit"`
	AccessTokenTTL  time.Duration `yaml:"access_token_ttl"`
	RefreshTokenTTL time.Duration `yaml:"refresh_token_ttl"`
}

type Server struct {
	AgentSocket       string          `yaml:"agent_socket"`
	RateLimit         ServerRateLimit `yaml:"rate_limit"`
	ListenAddr        string          `yaml:"listen_addr"`
	TrustedProxyCIDRs []netip.Prefix  `yaml:"trusted_proxy_cidrs"`
}

type Database struct {
	Host     string `yaml:"host"`
	Port     int    `yaml:"port"`
	Name     string `yaml:"name"`
	User     string `yaml:"user"`
	Password string `yaml:"password"`
	SSLMode  string `yaml:"ssl_mode"`
}

func Load(path string) (Config, error) {
	file, err := os.Open(path)
	if err != nil {
		return Config{}, errors.New("cannot read config file")
	}
	defer file.Close()

	decoder := yaml.NewDecoder(file)
	var document yaml.Node
	if err := decoder.Decode(&document); err != nil {
		return Config{}, errors.New("config must contain valid YAML")
	}
	var extra yaml.Node
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return Config{}, errors.New("config must contain exactly one YAML document")
	}
	if len(document.Content) != 1 {
		return Config{}, errors.New("config must contain a mapping")
	}
	if err := validateKeys(document.Content[0]); err != nil {
		return Config{}, err
	}
	if err := validateNode(document.Content[0], reflect.TypeFor[Config](), ""); err != nil {
		return Config{}, err
	}

	cfg := Config{
		Server:   Server{ListenAddr: "127.0.0.1:10001", RateLimit: DefaultServerRateLimit()},
		Database: Database{Port: 5432, SSLMode: "verify-full"},
		Auth: Auth{
			AccessTokenTTL:  2 * time.Hour,
			RefreshTokenTTL: 30 * 24 * time.Hour,
			RateLimit:       DefaultAuthRateLimit(),
		},
	}
	if err := document.Decode(&cfg); err != nil {
		return Config{}, errors.New("config field has an invalid value")
	}

	fileEnv, err := godotenv.Read(filepath.Join(filepath.Dir(path), ".env"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Config{}, errors.New("cannot read or parse config .env file")
	}
	if err := applyOverrides(&cfg, fileEnv); err != nil {
		return Config{}, err
	}
	credential := func(name, fallback string) string {
		key, ok := os.LookupEnv(name)
		if !ok {
			key = fileEnv[name]
		}
		if strings.TrimSpace(key) == "" {
			return fallback
		}
		return key
	}
	if err := cfg.MCP.resolve(credential); err != nil {
		return Config{}, err
	}
	if cfg.LLM != nil {
		cfg.LLM.APIKey = credential(cfg.LLM.EnvKey, cfg.LLM.APIKey)
		if err := cfg.LLM.validate(); err != nil {
			return Config{}, err
		}
	}
	if err := cfg.validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func (c *Config) rateLimits() []struct {
	path   string
	target *RateLimit
} {
	return []struct {
		path   string
		target *RateLimit
	}{
		{"server.rate_limit.ip", &c.Server.RateLimit.IP},
		{"auth.rate_limit.login_ip", &c.Auth.RateLimit.LoginIP},
		{"auth.rate_limit.login_email_ip", &c.Auth.RateLimit.LoginEmailIP},
		{"auth.rate_limit.refresh_ip", &c.Auth.RateLimit.RefreshIP},
	}
}

func (c Config) validate() error {
	if (c.BootstrapAdmin.Email == "") != (c.BootstrapAdmin.Password == "") {
		return errors.New("bootstrap_admin.email and bootstrap_admin.password must be set together")
	}

	for _, field := range c.rateLimits() {
		if field.target.Limit <= 0 || field.target.Window <= 0 {
			return fmt.Errorf("%s limit and window must be positive", field.path)
		}
	}

	if c.Server.AgentSocket != "" && !filepath.IsAbs(c.Server.AgentSocket) {
		return errors.New("server.agent_socket must be an absolute path")
	}
	_, portText, err := net.SplitHostPort(c.Server.ListenAddr)
	if err != nil {
		return errors.New("server.listen_addr must be a host:port address")
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return errors.New("server.listen_addr must have a port in 1..65535")
	}
	required := []struct {
		name  string
		value string
	}{
		{"host", c.Database.Host},
		{"name", c.Database.Name},
		{"user", c.Database.User},
		{"password", c.Database.Password},
	}
	for _, field := range required {
		if field.value == "" || (field.name != "password" && strings.TrimSpace(field.value) == "") {
			return fmt.Errorf("database.%s is required", field.name)
		}
	}
	if c.Database.Port < 1 || c.Database.Port > 65535 {
		return errors.New("database.port must be in 1..65535")
	}
	if c.Database.SSLMode != "verify-full" && c.Database.SSLMode != "disable" {
		return errors.New("database.ssl_mode must be verify-full or disable")
	}
	if c.Auth.AccessTokenTTL <= 0 || c.Auth.RefreshTokenTTL <= c.Auth.AccessTokenTTL {
		return errors.New("auth token lifetimes must be positive with refresh longer than access")
	}
	return nil
}
