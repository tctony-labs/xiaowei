import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { openSession, type Services } from "../framed/index.js";
import { frames, prefix } from "./framing.js";

export type { Services } from "../framed/index.js";

export async function listen(path: string, onSocket: (socket: Socket) => void) {
  const server = createServer(onSocket);
  server.listen(path);
  await once(server, "listening");
  return server;
}

export function accept(socket: Socket, services: Services) {
  return attach(socket, "listen", services);
}

export async function connect(path: string, services: Services) {
  const socket = createConnection(path);
  await once(socket, "connect");
  return attach(socket, "dial", services);
}

async function attach(socket: Socket, role: "listen" | "dial", services: Services) {
  const incoming = frames(socket);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const endpoint = {
    send(bytes: Uint8Array) {
      if (socket.destroyed) throw new Error("socket closed");
      socket.write(prefix(bytes));
    },
    async receive() {
      const next = await incoming.next();
      return next.done ? null : next.value;
    },
    async close() {
      socket.destroy();
      await closed;
    },
  };
  try {
    const session = await openSession({ role, endpoint }, services);
    return { ...session, closed };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
