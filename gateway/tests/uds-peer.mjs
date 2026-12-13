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
const watch = {
  ...route("Fixture"),
  name: "testing.Fixture.Watch",
  output: "testing.Changed",
  kind: "serverStreaming",
};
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
  services.handlers.push({
    route: watch,
    async streamHandler(payload, client) {
      if (payload[1] === 3) await client.invoke(remote, payload);
      return {
        async *[Symbol.asyncIterator]() {
          await client.invoke(remote, payload);
          yield new Uint8Array();
          yield Uint8Array.of(10, 2, 16, 1);
        },
      };
    },
  });
  const server = await listen(path, async (socket) => {
    const session = await accept(socket, services);
    await session.closed;
    server.close();
  });
  console.log("ready");
} else {
  services.required.push({ route: watch });
  const session = await connect(path, services);
  try {
    const chunks = [];
    const stream = await session.client.stream(watch, new Uint8Array());
    for await (const item of stream) chunks.push([...item]);
    assert.deepEqual(chunks, [[], [10, 2, 16, 1]]);
    const failed = await session.client.stream(watch, Uint8Array.of(16, 2));
    await assert.rejects(failed.next(), { detail: { code: "NOT_FOUND", message: "missing" } });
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
