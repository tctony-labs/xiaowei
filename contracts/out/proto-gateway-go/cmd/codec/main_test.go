package main

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/encoding/prototext"
	"google.golang.org/protobuf/proto"
)

func TestProtocolVectors(t *testing.T) {
	name := new(pb.Frame).ProtoReflect().Descriptor().FullName()
	if name != "xiaowei.gateway.v1.Frame" {
		t.Fatalf("unexpected frame type %s", name)
	}

	data, err := os.ReadFile("../../../../tests/protocol-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors []struct {
		Name      string
		TextProto string
		Hex       string
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}

	for _, vector := range vectors {
		t.Run(vector.Name, func(t *testing.T) {
			var expected, actual pb.Frame
			if err := prototext.Unmarshal([]byte(vector.TextProto), &expected); err != nil {
				t.Fatal(err)
			}

			wire, err := hex.DecodeString(vector.Hex)
			if err != nil {
				t.Fatal(err)
			}
			if err := proto.Unmarshal(wire, &actual); err != nil {
				t.Fatal(err)
			}
			if !proto.Equal(&expected, &actual) {
				t.Fatal("binary frame differs from TextProto")
			}
		})
	}
}
