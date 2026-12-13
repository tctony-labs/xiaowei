import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { Account, ConnectionObserver, type ConnectionSnapshot } from "proto-mobile-ts";
import { bindClient, bindHandlers, connectNsh } from "xiaowei-gateway/nsh";
import { GatewayEndpoint } from "xiaowei-mobile-nsh";

export async function openGateway(onConnection: (snapshot: ConnectionSnapshot) => void) {
  const gateway = await connectNsh(
    (hello) => GatewayEndpoint.open(hello),
    bindHandlers(ConnectionObserver, {
      changed(update) {
        onConnection(update);
        return create(EmptySchema);
      },
    }),
  );
  return {
    account: bindClient(Account, gateway.client),
    close: gateway.close,
  };
}
