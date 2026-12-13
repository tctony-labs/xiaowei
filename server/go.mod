module github.com/tctony-labs/xiaowei/server

go 1.26.0

toolchain go1.26.5

require (
	github.com/coder/websocket v1.8.15
	github.com/jackc/pgx/v5 v5.11.0
	github.com/joho/godotenv v1.5.1
	github.com/sky-valley/pi v1.10.38
	github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go v0.0.0
	go.yaml.in/yaml/v3 v3.0.5
	golang.org/x/crypto v0.57.0
	google.golang.org/protobuf v1.36.11
)

require github.com/stretchr/testify v1.12.1 // indirect

require (
	github.com/google/uuid v1.6.0
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	github.com/tctony-labs/xiaowei/contracts/out/proto-server-go v0.0.0
	github.com/tctony-labs/xiaowei/gateway/go v0.0.0
	golang.org/x/sync v0.24.0 // indirect
	golang.org/x/sys v0.49.0 // indirect
	golang.org/x/text v0.42.0 // indirect
)

replace (
	github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go => ../contracts/out/proto-gateway-go
	github.com/tctony-labs/xiaowei/contracts/out/proto-server-go => ../contracts/out/proto-server-go
	github.com/tctony-labs/xiaowei/gateway/go => ../gateway/go
)
