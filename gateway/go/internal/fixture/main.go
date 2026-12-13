package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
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
	ctx := context.Background()
	if listener {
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
	peer, err := gw.Connect(ctx, path, services)
	check(err)
	defer peer.Close()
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
