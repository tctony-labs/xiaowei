import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GatewayFailure } from "../src/core/protocol.js";
import { frames, prefix } from "../src/uds/framing.js";
import { accept, connect, listen } from "../src/uds/index.js";

async function collect(source: AsyncIterable<Buffer>) {
  const result: Buffer[] = [];
  for await (const frame of source) result.push(frame);
  return result;
}

async function* chunks(...parts: Buffer[]) {
  yield* parts;
}

test("UDS lengths exclude the header and support split and coalesced frames", async () => {
  const hello = Buffer.from("08011204746573742200", "hex");
  const bytes = prefix(hello);
  assert.equal(bytes.toString("hex"), "0000000a08011204746573742200");
  const source = chunks(
    bytes.subarray(0, 1),
    bytes.subarray(1, 6),
    Buffer.concat([bytes.subarray(6), bytes]),
  );
  assert.deepEqual(await collect(frames(source)), [hello, hello]);
});

test("UDS rejects empty, oversized and truncated frames", async () => {
  for (const hex of ["00", "00000000", "00900001", "0000000208"]) {
    await assert.rejects(collect(frames(chunks(Buffer.from(hex, "hex")))));
  }
});

test("closing one connection releases calls and leaves the listener usable", {
  timeout: 5000,
}, async (t) => {
  const work = mkdtempSync(join(tmpdir(), "gw-"));
  const path = join(work, "test");
  const route = {
    kind: "unary" as const,
    name: "testing.Fixture.Echo",
    input: "testing.Envelope",
    output: "testing.Envelope",
    controlVersion: 3,
    contractVersion: 1,
  };
  const peer = { caller: "fixture", trusted: true };
  let count = 0;
  const server = await listen(path, async (socket) => {
    const connection = await accept(socket, {
      peer,
      handlers: [
        {
          route,
          async handler(payload) {
            if (++count === 1) await connection.close();
            return payload;
          },
        },
      ],
    });
  });
  t.after(() => {
    server.close();
    rmSync(work, { recursive: true, force: true });
  });
  const open = () => connect(path, { handlers: [], peer, required: [{ route }] });
  const first = await open();
  const payload = new Uint8Array();
  await assert.rejects(
    first.client.invoke(route, payload),
    (error) => error instanceof GatewayFailure && error.detail.code === "OWNER_UNAVAILABLE",
  );
  await first.closed;
  const second = await open();
  try {
    assert.equal((await second.client.invoke(route, payload)).length, 0);
  } finally {
    await second.close();
  }
});
