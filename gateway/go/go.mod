module github.com/tctony-labs/xiaowei/gateway/go

go 1.26.0

toolchain go1.26.5

require (
	github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go v0.0.0
	google.golang.org/protobuf v1.36.6
)

replace github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go => ../../contracts/out/proto-gateway-go
