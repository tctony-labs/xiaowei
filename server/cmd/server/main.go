package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/tctony-labs/xiaowei/server/internal/assistant"
	"github.com/tctony-labs/xiaowei/server/internal/auth"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"github.com/tctony-labs/xiaowei/server/internal/db"
	"github.com/tctony-labs/xiaowei/server/internal/httpapi"
	"github.com/tctony-labs/xiaowei/server/internal/llm"
	"github.com/tctony-labs/xiaowei/server/internal/scheduler"
)

func main() {
	configPath := flag.String("config", "config/server.yaml", "path to the server YAML configuration")
	checkConfig := flag.Bool("check-config", false,
		"validate configuration without connecting to the database or serving HTTP")
	flag.Parse()
	if flag.NArg() != 0 {
		slog.Error("unexpected positional arguments")
		os.Exit(1)
	}
	if err := run(*configPath, *checkConfig); err != nil {
		slog.Error("server failed", "error", err)
		os.Exit(1)
	}
}

func run(configPath string, checkConfig bool) error {
	if checkConfig {
		if _, err := config.Load(configPath); err != nil {
			return fmt.Errorf("check config %s: %w", configPath, err)
		}
		slog.Info("server configuration valid", "path", configPath)
		return nil
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return serve(ctx, configPath)
}

func serve(ctx context.Context, configPath string) error {
	cfg, err := config.Load(configPath)
	if err != nil {
		return err
	}
	slog.Info("server configuration loaded", "path", configPath)

	// pgx also understands libpq variables. Only unified config and explicit XIAOWEI_* overrides apply here.
	for _, name := range []string{
		"PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSFILE",
		"PGAPPNAME", "PGCONNECT_TIMEOUT", "PGSSLMODE", "PGSSLKEY", "PGSSLCERT",
		"PGSSLSNI", "PGSSLROOTCERT", "PGSSLPASSWORD", "PGSSLNEGOTIATION",
		"PGTARGETSESSIONATTRS", "PGSERVICE", "PGSERVICEFILE", "PGTZ", "PGOPTIONS",
		"PGMINPROTOCOLVERSION", "PGMAXPROTOCOLVERSION", "PGCHANNELBINDING", "PGREQUIREAUTH",
	} {
		if err := os.Unsetenv(name); err != nil {
			return errors.New("cannot isolate PostgreSQL environment")
		}
	}

	startupCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	store, err := db.Open(startupCtx, db.Options{
		Host:     cfg.Database.Host,
		Port:     cfg.Database.Port,
		Database: cfg.Database.Name,
		User:     cfg.Database.User,
		Password: cfg.Database.Password,
		SSLMode:  cfg.Database.SSLMode,
	})
	cancel()
	if err != nil {
		return err
	}
	defer store.Close()
	slog.Info("PostgreSQL connected")
	authService, err := auth.New(store, auth.Options{
		AccessTokenTTL: cfg.Auth.AccessTokenTTL, RefreshTokenTTL: cfg.Auth.RefreshTokenTTL,
	})
	if err != nil {
		return err
	}

	if cfg.BootstrapAdmin.Email != "" {
		bootstrapCtx, bootstrapCancel := context.WithTimeout(ctx, 30*time.Second)
		err := authService.InitializeAdmin(bootstrapCtx, cfg.BootstrapAdmin.Email, cfg.BootstrapAdmin.Password)
		bootstrapCancel()
		if err != nil {
			return err
		}
	}
	cfg.BootstrapAdmin = config.BootstrapAdmin{}

	api := httpapi.NewAPI(store.Ping, authService, cfg.Auth.RateLimit)
	if cfg.Server.AgentSocket != "" {
		model, err := llm.NewModel(ctx, cfg.LLM)
		if err != nil {
			return err
		}
		agent, err := assistant.Listen(cfg.Server.AgentSocket, model, cfg.MCP.Servers...)
		if err != nil {
			return fmt.Errorf("listen for Agent: %w", err)
		}
		defer agent.Close()
		api.RegisterAssistant(agent)
	}

	listener, err := net.Listen("tcp", cfg.Server.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen HTTP: %w", err)
	}
	connections := httpapi.NewConnectionHub(api)
	defer connections.Close()
	handler := httpapi.NewHandler(api, cfg.Server.RateLimit, connections)
	handler = httpapi.WithTrustedProxies(handler, cfg.Server.TrustedProxyCIDRs)
	if len(cfg.Server.TrustedProxyCIDRs) > 0 {
		slog.Info("trusted reverse proxies configured", "networks", len(cfg.Server.TrustedProxyCIDRs))
	}
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	failures := make(chan error, 1)
	stopCleanup := scheduler.Start(ctx, scheduler.Task{
		Name:     "authentication_cleanup",
		Interval: 24 * time.Hour,
		Timeout:  time.Minute,
		Run: func(ctx context.Context) error {
			result, err := store.CleanupAuthRecords(ctx, time.Now())
			if err != nil {
				return err
			}
			slog.Info("authentication records cleaned", "sessions", result.Sessions,
				"expired_access_tokens", result.AccessTokens)
			return nil
		},
	})
	defer stopCleanup()

	go func() { failures <- server.Serve(listener) }()
	slog.Info("server listening", "address", listener.Addr().String())

	select {
	case err := <-failures:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		slog.Info("server stopping")
		connections.Close()
		if err := server.Shutdown(shutdownCtx); err != nil {
			_ = server.Close()
			return err
		}
		if err := <-failures; !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		slog.Info("server stopped")
		return nil
	}
}
