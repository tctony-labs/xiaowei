package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
)

func route(name string) *pb.Route {
	return &pb.Route{
		Name: "testing." + name + ".Echo", Input: "testing.Envelope", Output: "testing.Envelope",
		ControlVersion: 3, ContractVersion: 1,
	}
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	listener := os.Args[1] == "listen"
	path := os.Args[2]
	local, remote := route("Fixture"), route("PeerFixture")
	if !listener {
		local, remote = remote, local
	}
	handler := func(ctx context.Context, peer *gw.Peer, data, _ []byte) ([]byte, error) {
		if listener {
			return peer.Invoke(ctx, &pb.Call{Route: remote, Payload: data})
		}
		if bytes.Equal(data, []byte{16, 2}) {
			return nil, &gw.Error{Code: "NOT_FOUND", Message: "missing"}
		}
		return data, nil
	}
	registration := &pb.RouteRegistration{
		Route: local, Kind: pb.MethodKind_METHOD_KIND_UNARY, TimeoutMs: 5000, MaxConcurrency: 4,
	}
	services := gw.Services{
		Exports:  []gw.Method{{Registration: registration, Handle: handler}},
		Required: []gw.Requirement{{Route: remote}},
	}
	watch := route("Fixture")
	watch.Name = "testing.Fixture.Watch"
	watch.Output = "testing.Changed"
	kind := pb.MethodKind_METHOD_KIND_SERVER_STREAMING
	ctx := context.Background()
	if listener {
		method := gw.Method{
			Registration: &pb.RouteRegistration{
				Route: watch, Kind: kind, TimeoutMs: 5000, MaxConcurrency: 4,
				StreamPolicy: gw.DefaultStreamPolicy(),
			},
			Open: func(ctx context.Context, peer *gw.Peer, data []byte) (gw.Source, error) {
				call := &pb.Call{Route: remote, Payload: data}
				if bytes.Equal(data, []byte{16, 3}) {
					if _, err := peer.Invoke(ctx, call); err != nil {
						return nil, err
					}
				}
				step := 0
				return func(ctx context.Context) ([]byte, error) {
					step++
					switch step {
					case 1:
						_, err := peer.Invoke(ctx, call)
						return nil, err
					case 2:
						return []byte{10, 2, 16, 1}, nil
					default:
						return nil, io.EOF
					}
				}, nil
			},
		}
		services.Exports = append(services.Exports, method)
		server, err := gw.Listen(path)
		check(err)
		defer server.Close()
		fmt.Println("ready")
		socket, err := server.AcceptUnix()
		check(err)
		peer, err := gw.Accept(ctx, socket, services)
		check(err)
		<-peer.Done()
		return
	}
	services.Required = append(services.Required, gw.Requirement{Route: watch, Kind: kind})
	peer, err := gw.Connect(ctx, path, services)
	check(err)
	defer peer.Close()
	stream, err := peer.Open(ctx, &pb.Call{Route: watch})
	check(err)
	for _, want := range [][]byte{nil, {10, 2, 16, 1}} {
		data, err := stream.Next(ctx)
		check(err)
		if !bytes.Equal(data, want) {
			panic("invalid chunk")
		}
	}
	if _, err := stream.Next(ctx); !errors.Is(err, io.EOF) {
		panic("expected done")
	}
	failed, err := peer.Open(ctx, &pb.Call{Route: watch, Payload: []byte{16, 2}})
	check(err)
	var streamFailure *gw.Error
	_, err = failed.Next(ctx)
	if !errors.As(err, &streamFailure) || streamFailure.Code != "NOT_FOUND" {
		panic("missing stream error")
	}
	for _, payload := range [][]byte{nil, {16, 1}} {
		data, err := peer.Invoke(ctx, &pb.Call{Route: remote, Payload: payload})
		check(err)
		if !bytes.Equal(payload, data) {
			panic("wrong response")
		}
	}
	_, err = peer.Invoke(ctx, &pb.Call{Route: remote, Payload: []byte{16, 2}})
	var failure *gw.Error
	if !errors.As(err, &failure) || failure.Code != "NOT_FOUND" {
		panic("missing nested error")
	}
}
