import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import {
  Account,
  Chat,
  ChatInputSchema,
  ChatStopSchema,
  type ChatUpdate,
  ConnectionObserver,
  type ConnectionSnapshot,
} from "proto-mobile-ts";
import { bindClient, bindHandlers, bindStreamClient, connectNsh } from "xiaowei-gateway/nsh";
import { GatewayEndpoint } from "xiaowei-mobile-nsh";

export async function openGateway(
  local: boolean,
  onConnection: (snapshot: ConnectionSnapshot) => void,
) {
  const gateway = await connectNsh(
    (hello) => GatewayEndpoint.open(hello, local),
    bindHandlers(ConnectionObserver, {
      changed(update) {
        onConnection(update);
        return create(EmptySchema);
      },
    }),
  );
  const chat = bindClient(Chat, gateway.client);
  const streams = bindStreamClient(Chat, gateway.client);
  return {
    account: bindClient(Account, gateway.client),
    chat: {
      async observe(signal: AbortSignal, receive: (update: ChatUpdate) => void) {
        const stream = await streams.observe(create(EmptySchema), { signal });
        for await (const update of stream) {
          if (signal.aborted) break;
          receive(update);
        }
      },
      async send(sessionId: string, text: string) {
        const response = await chat.send(create(ChatInputSchema, { sessionId, text }));
        return response.runId;
      },
      async stop(sessionId: string, runId: string) {
        await chat.stop(create(ChatStopSchema, { sessionId, runId }));
      },
    },
    close: gateway.close,
  };
}

export type ChatClient = Awaited<ReturnType<typeof openGateway>>["chat"];
