import assert from "node:assert/strict";
import { GatewayFailure } from "xiaowei-gateway";
import { accept, connect, listen } from "xiaowei-gateway/uds";

function route(name) {
  return {
    name: `testing.${name}.Echo`,
    kind: "unary",
    input: "testing.Envelope",
    output: "testing.Envelope",
    controlVersion: 3,
    contractVersion: 1,
  };
}

const [, , role, path] = process.argv;
const listener = role === "listen";
const local = route(listener ? "Fixture" : "PeerFixture");
const remote = route(listener ? "PeerFixture" : "Fixture");
const services = {
  peer: { caller: "fixture", trusted: true },
  required: [{ route: remote }],
  handlers: [
    {
      route: local,
      handler(bytes, client) {
        if (listener) return client.invoke(remote, bytes);
        if (bytes[1] === 2) {
          throw new GatewayFailure({ code: "NOT_FOUND", message: "missing" });
        }
        return bytes;
      },
    },
  ],
};
if (listener) {
  const server = await listen(path, async (socket) => {
    const session = await accept(socket, services);
    await session.closed;
    server.close();
  });
  console.log("ready");
} else {
  const session = await connect(path, services);
  try {
    for (const data of [[], [16, 1]]) {
      const result = await session.client.invoke(remote, Uint8Array.from(data));
      assert.deepEqual([...result], data);
    }
    await assert.rejects(session.client.invoke(remote, Uint8Array.of(16, 2)), {
      detail: { code: "NOT_FOUND", message: "missing" },
    });
  } finally {
    await session.close();
  }
}
