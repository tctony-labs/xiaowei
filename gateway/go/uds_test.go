package gateway

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net"
	"testing"
	"testing/iotest"
	"time"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/proto"
)

func TestFrameBoundaries(t *testing.T) {
	var stream bytes.Buffer
	hello := &pb.Frame{
		Version: 1, Generation: "test", Body: &pb.Frame_Hello{Hello: &pb.Manifest{}},
	}
	for range 2 {
		if err := writeFrame(&stream, hello); err != nil {
			t.Fatal(err)
		}
	}
	if binary.BigEndian.Uint32(stream.Bytes()) != 10 {
		t.Fatal("length includes something other than the Frame")
	}
	reader := iotest.OneByteReader(&stream)
	for range 2 {
		frame, err := readFrame(reader)
		if err != nil || !proto.Equal(hello, frame) {
			t.Fatal(frame, err)
		}
	}
	for _, data := range [][]byte{
		{0, 0}, {0, 0, 0, 0}, {0, 144, 0, 1}, {0, 0, 0, 2, 8}, {0, 0, 0, 1, 255},
	} {
		if _, err := readFrame(bytes.NewReader(data)); err == nil {
			t.Fatalf("accepted %x", data)
		}
	}
}

func TestCloseInterruptsPendingCallAndHandler(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	route := &pb.Route{
		Name: "testing.Fixture.Echo", Input: "testing.Envelope", Output: "testing.Envelope",
		ControlVersion: 3, ContractVersion: 1,
	}
	started := make(chan struct{})
	stopped := make(chan struct{})
	handler := func(ctx context.Context, _ *Peer, _, options []byte) ([]byte, error) {
		if options == nil || len(options) != 0 {
			t.Error("lost explicitly empty service options")
		}
		close(started)
		<-ctx.Done()
		close(stopped)
		return nil, ctx.Err()
	}
	registration := &pb.RouteRegistration{
		Route: route, Kind: pb.MethodKind_METHOD_KIND_UNARY,
		TimeoutMs: 5000, MaxConcurrency: 1, OptionsSchema: proto.String("testing.Envelope"),
	}
	server := make(chan *Peer, 1)
	go func() {
		peer, err := attach(ctx, a, true, Services{
			Exports: []Method{{Registration: registration, Handle: handler}},
		})
		if err != nil {
			t.Error(err)
		}
		server <- peer
	}()
	client, err := attach(ctx, b, false, Services{})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	peer := <-server
	if peer == nil {
		t.Fatal("handshake failed")
	}
	defer peer.Close()
	result := make(chan error, 1)
	go func() {
		_, err := client.Invoke(ctx, &pb.Call{Route: route, ServiceOptions: []byte{}})
		result <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	peer.Close()
	var failure *Error
	if err := <-result; !errors.As(err, &failure) || failure.Code != "OWNER_UNAVAILABLE" {
		t.Fatalf("unexpected close error: %v", err)
	}
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}
