// Package main round-trips one raw Gateway frame for cross-language tests.
package main

import (
	"fmt"
	"io"
	"os"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	"google.golang.org/protobuf/proto"
)

func main() {
	if err := roundTrip(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func roundTrip() error {
	input, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}

	var frame pb.Frame
	if err := proto.Unmarshal(input, &frame); err != nil {
		return err
	}

	output, err := proto.Marshal(&frame)
	if err != nil {
		return err
	}

	_, err = os.Stdout.Write(output)
	return err
}
