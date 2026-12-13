package assistant

import (
	"context"

	pb "github.com/tctony-labs/xiaowei/contracts/out/proto-gateway-go/gen/gateway"
	host "github.com/tctony-labs/xiaowei/contracts/out/proto-server-go/gen/xiaowei/agenthost"
	gw "github.com/tctony-labs/xiaowei/gateway/go"
	"github.com/tctony-labs/xiaowei/server/internal/config"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
)

// Export only on the private Agent socket. Never forward env keys or unrelated settings.
func mcpMethod(servers []config.MCPServer) gw.Method {
	snapshot := &host.GetServersResponse{}
	for _, server := range servers {
		entry := &host.McpServer{
			Id:        server.ID,
			Url:       server.URL,
			TimeoutMs: uint64(server.RequestTimeout().Milliseconds()),
		}
		if server.BearerToken != "" {
			entry.BearerToken = proto.String(server.BearerToken)
		}
		snapshot.Servers = append(snapshot.Servers, entry)
	}
	methods := host.File_xiaowei_agenthost_mcp_proto.Services().ByName("Mcp").Methods()
	return gw.Method{
		Registration: &pb.RouteRegistration{
			Route:          gw.RouteFor(methods.ByName("GetServers")),
			Kind:           pb.MethodKind_METHOD_KIND_UNARY,
			MaxConcurrency: 1,
			TimeoutMs:      5000,
		},
		Handle: func(_ context.Context, _ *gw.Peer, data, _ []byte) ([]byte, error) {
			if proto.Unmarshal(data, &emptypb.Empty{}) != nil {
				return nil, &gw.Error{Code: "INVALID_ARGUMENT", Message: "invalid MCP query"}
			}
			return proto.Marshal(snapshot)
		},
	}
}
