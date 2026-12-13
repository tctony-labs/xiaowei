package gateway

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
)

func streamPair(
	t *testing.T, policy *pb.StreamPolicy, open StreamHandler,
) (*Peer, *Peer, *pb.Call) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, b := net.Pipe()
	route := &pb.Route{
		Name: "testing.Fixture.Watch", Input: "testing.Envelope", Output: "testing.Changed",
		ControlVersion: 3, ContractVersion: 1,
	}
	method := Method{
		Registration: &pb.RouteRegistration{
			Route: route, Kind: streaming, TimeoutMs: 5000, MaxConcurrency: 4,
			StreamPolicy: policy,
		},
		Open: open,
	}
	accepted := make(chan *Peer, 1)
	go func() {
		peer, err := attach(ctx, a, true, Services{Exports: []Method{method}})
		if err != nil {
			t.Error(err)
		}
		accepted <- peer
	}()
	client, err := attach(ctx, b, false, Services{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	server := <-accepted
	if server == nil {
		t.Fatal("handshake failed")
	}
	t.Cleanup(server.Close)
	return client, server, &pb.Call{Route: route}
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var failure *Error
	if !errors.As(err, &failure) || failure.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestStreamLimits(t *testing.T) {
	policy := DefaultStreamPolicy()
	policy.MaxChunkBytes = 1
	policy.MaxCallerStreams = 1
	client, _, call := streamPair(t, policy, func(context.Context, *Peer, []byte) (Source, error) {
		return func(context.Context) ([]byte, error) { return []byte{1, 2}, nil }, nil
	})
	stream, err := client.Open(t.Context(), call)
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Open(t.Context(), call)
	requireCode(t, err, "RESOURCE_EXHAUSTED")
	_, err = stream.Next(t.Context())
	requireCode(t, err, "RESOURCE_EXHAUSTED")
	again, err := client.Open(t.Context(), call)
	if err != nil {
		t.Fatal(err)
	}
	again.Cancel()
}

func TestStreamTermination(t *testing.T) {
	for _, phase := range []string{"open", "idle", "next", "total", "cancel", "disconnect"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			policy := DefaultStreamPolicy()
			switch phase {
			case "open":
				policy.OpenTimeoutMs = 30
			case "idle":
				policy.ConsumerIdleMs = 30
			case "next":
				policy.ProducerIdleMs = 30
			case "total":
				policy.TotalMs = 30
			}
			started := make(chan struct{})
			stopped := make(chan struct{})
			open := func(life context.Context, _ *Peer, _ []byte) (Source, error) {
				context.AfterFunc(life, func() { close(stopped) })
				if phase == "open" {
					<-life.Done()
					return nil, life.Err()
				}
				return func(context.Context) ([]byte, error) {
					close(started)
					<-life.Done()
					return nil, life.Err()
				}, nil
			}
			client, server, call := streamPair(t, policy, open)
			stream, err := client.Open(ctx, call)
			want := "TIMEOUT"
			if phase != "open" {
				if err != nil {
					t.Fatal(err)
				}
				switch phase {
				case "idle":
					<-stream.ctx.Done()
				case "cancel", "disconnect":
					go func() {
						select {
						case <-started:
						case <-ctx.Done():
							return
						}
						if phase == "cancel" {
							stream.Cancel()
						} else {
							server.Close()
						}
					}()
					want = "CANCELLED"
					if phase == "disconnect" {
						want = "OWNER_UNAVAILABLE"
					}
				}
				_, err = stream.Next(ctx)
			}
			requireCode(t, err, want)
			select {
			case <-stopped:
			case <-ctx.Done():
				t.Fatal("stream handler was not released")
			}
		})
	}
}

func TestStreamRefOptIn(t *testing.T) {
	client, _, call := streamPair(t, DefaultStreamPolicy(),
		func(context.Context, *Peer, []byte) (Source, error) {
			t.Error("unexpected handler call")
			return nil, errors.New("unauthorized request")
		})
	call.ContextRef = []byte("untrusted")
	_, err := client.Open(t.Context(), call)
	requireCode(t, err, "UNAUTHORIZED")
	call.ContextRef = make([]byte, maxOptions+1)
	_, err = client.Open(t.Context(), call)
	requireCode(t, err, "RESOURCE_EXHAUSTED")
}
