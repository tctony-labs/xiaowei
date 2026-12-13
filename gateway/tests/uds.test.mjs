import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { FrameSchema } from "proto-gateway-ts";
import { root } from "../../scripts/tests/rust-napi-fixtures.mjs";

const work = mkdtempSync(join(tmpdir(), "gw-"));
after(() => rmSync(work, { recursive: true, force: true }));
const go = join(work, "go");
execFileSync("go", ["build", "-o", go, "./internal/fixture"], { cwd: join(root, "gateway/go") });
const build = execFileSync(
  "cargo",
  [
    "build",
    "--locked",
    "-p",
    "xw-gateway",
    "--features",
    "uds",
    "--example",
    "uds_fixture",
    "--message-format=json",
  ],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const rust = build
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((entry) => entry.target?.name === "uds_fixture" && entry.executable).executable;
const peers = {
  go: [go],
  rust: [rust],
  node: [process.execPath, "--conditions=source", "--import", "tsx", "../tests/uds-peer.mjs"],
};

function start(t, language, role, path, reject = false) {
  const [program, ...args] = peers[language];
  const child = spawn(program, [...args, role, path], {
    cwd: join(root, "gateway/ts"),
    stdio: ["ignore", "pipe", reject ? "ignore" : "inherit"],
  });
  const exit = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  return { child, exit };
}

async function listening(t, language, path, reject = false) {
  const server = start(t, language, "listen", path, reject);
  const [ready] = await Promise.race([once(server.child.stdout, "data"), server.exit]);
  assert.equal(String(ready).trim(), "ready");
  return server;
}

for (const listener of Object.keys(peers)) {
  for (const dialer of Object.keys(peers)) {
    test(`UDS ${listener} listens, ${dialer} connects and answers nested calls during pulls`, {
      timeout: 15000,
    }, async (t) => {
      const path = join(work, `${listener}-${dialer}`);
      const server = await listening(t, listener, path);
      const client = start(t, dialer, "dial", path);
      assert.deepEqual(await client.exit, [0, null]);
      assert.deepEqual(await server.exit, [0, null]);
    });
  }
}

// Speak v1 directly to exercise input that a conforming peer would never send.
function encode(frame) {
  const data = toBinary(FrameSchema, create(FrameSchema, frame));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Buffer.concat([header, data]);
}

async function* read(socket) {
  let buffer = Buffer.alloc(0);
  for await (const part of socket) {
    buffer = Buffer.concat([buffer, part]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE()) {
      const end = 4 + buffer.readUInt32BE();
      yield fromBinary(FrameSchema, buffer.subarray(4, end));
      buffer = buffer.subarray(end);
    }
  }
}

for (const language of Object.keys(peers)) {
  test(`UDS ${language} rejects incompatible handshakes and isolates bad calls`, {
    timeout: 15000,
  }, async (t) => {
    for (const scenario of ["version", "missing", "schema", "options", "policy", "valid"]) {
      const path = join(work, `${language}-${scenario}`);
      const reject = scenario !== "valid";
      const server = await listening(t, language, path, reject);
      const socket = createConnection(path);
      t.after(() => socket.destroy());
      const incoming = read(socket);
      const { value: hello } = await incoming.next();
      assert.equal(hello.body.case, "hello");
      assert.equal(hello.id, "");
      assert.equal(hello.version, 1);
      assert.ok(hello.generation);
      const session = { generation: hello.generation, version: 1 };
      const exported = hello.body.value.routes.find((entry) => entry.route.name.endsWith(".Echo"));
      const route = { ...exported.route, name: "testing.PeerFixture.Echo" };
      const peer = { ...exported, route };
      if (scenario === "schema") route.output = "testing.Changed";
      if (scenario === "options") peer.optionsSchema = "testing.Envelope";
      const routes = scenario === "missing" ? [] : [peer];
      if (scenario === "policy") {
        const watch = hello.body.value.routes.find((r) => r.route.name.endsWith(".Watch"));
        routes.push({
          ...watch,
          route: { ...watch.route, name: "testing.PeerFixture.Watch" },
          streamPolicy: { ...watch.streamPolicy, maxChunkBytes: 0 },
        });
      }
      const ready = encode({
        ...session,
        version: scenario === "version" ? 2 : 1,
        body: { case: "ready", value: { routes } },
      });
      if (reject) {
        socket.write(ready);
        assert.equal((await incoming.next()).done, true);
        const [code] = await server.exit;
        assert.ok(code > 0, "fixture must report a failed handshake");
        continue;
      }
      function invoke(id, route, fields = {}) {
        return encode({ ...session, id, body: { case: "invoke", value: { route, ...fields } } });
      }
      socket.write(ready.subarray(0, 2));
      socket.write(
        Buffer.concat([
          ready.subarray(2),
          invoke("d:1", { ...route, name: "testing.Missing.Echo" }),
          invoke("d:2", { ...exported.route, input: "testing.Changed" }),
          invoke("d:3", exported.route, { contextRef: Uint8Array.of(1) }),
        ]),
      );
      const expected = new Map([
        ["d:1", "UNKNOWN_ROUTE"],
        ["d:2", "INCOMPATIBLE"],
        ["d:3", "UNAUTHORIZED"],
      ]);
      for (let i = 0; i < 3; i++) {
        const { value: response } = await incoming.next();
        assert.equal(response.generation, session.generation);
        assert.equal(response.body.case, "result");
        assert.equal(response.body.value.outcome.case, "error");
        assert.equal(response.body.value.outcome.value.code, expected.get(response.id));
        assert.ok(expected.delete(response.id));
      }
      socket.write(
        encode({
          ...session,
          generation: "stale",
          id: "d:4",
          body: { case: "invoke", value: { route: exported.route } },
        }),
      );
      assert.equal((await incoming.next()).done, true);
      assert.deepEqual(await server.exit, [0, null]);
    }
  });
}

for (const language of Object.keys(peers)) {
  test(`UDS ${language} isolates cancellation during invoke, open and next`, {
    timeout: 15000,
  }, async (t) => {
    const path = join(work, `${language}-cancel`);
    const server = await listening(t, language, path);
    const socket = createConnection(path);
    t.after(() => socket.destroy());
    const reader = read(socket);
    const receive = async () => (await reader.next()).value;
    const { generation, body } = await receive();
    const entries = body.value.routes;
    const echo = entries.find((entry) => entry.route.name.endsWith(".Echo"));
    const watch = entries.find((entry) => entry.route.name.endsWith(".Watch"));
    assert.ok(watch?.streamPolicy);
    let seq = 0;
    function send(op, value, id = `d:${++seq}`) {
      socket.write(encode({ version: 1, generation, id, body: { case: op, value } }));
      return id;
    }
    const peer = { ...echo, route: { ...echo.route, name: "testing.PeerFixture.Echo" } };
    send("ready", { routes: [peer] }, "");
    async function reply(id, kind, code) {
      const frame = await receive();
      assert.equal(frame.id, id);
      const { outcome } = frame.body.value;
      assert.equal(outcome.case, kind);
      if (code) assert.equal(outcome.value.code, code);
      return outcome.value;
    }
    const open = () => send("streamOpen", { route: watch.route });
    const survivor = open();
    assert.deepEqual(await reply(survivor, "opened"), watch.streamPolicy);
    for (const phase of ["invoke", "open", "next"]) {
      let target;
      let request;
      if (phase === "invoke") {
        target = request = send("invoke", { route: echo.route });
      } else if (phase === "open") {
        target = request = send("streamOpen", {
          route: watch.route,
          payload: Uint8Array.of(16, 3),
        });
      } else {
        target = open();
        await reply(target, "opened");
        request = send("streamNext", target);
      }
      // The provider is waiting for this callback. Leave it unanswered until cancelled.
      const callback = await receive();
      assert.equal(callback.body.case, "invoke");
      if (phase === "next") {
        await reply(send("streamNext", target), "error", "CONFLICT");
      }
      const op = phase === "invoke" ? "invokeCancel" : "streamCancel";
      const cancellation = send(op, target);
      const expected = new Map([
        [request, "error"],
        [cancellation, "ack"],
      ]);
      let nestedCancelled = false;
      while (expected.size || !nestedCancelled) {
        const response = await receive();
        if (response.body.case === "invokeCancel") {
          assert.equal(response.body.value, callback.id);
          nestedCancelled = true;
          send("result", { outcome: { case: "ack", value: {} } }, response.id);
          continue;
        }
        assert.equal(response.body.case, "result");
        const { outcome } = response.body.value;
        assert.equal(outcome.case, expected.get(response.id));
        if (outcome.case === "error") assert.equal(outcome.value.code, "CANCELLED");
        assert.ok(expected.delete(response.id));
      }
      send("result", { outcome: { case: "data", value: new Uint8Array() } }, callback.id);
      await reply(send(op, target), "ack");
      if (phase !== "invoke") {
        await reply(send("streamNext", target), "error", "NOT_FOUND");
      }
    }
    const pending = send("streamNext", survivor);
    const callback = await receive();
    assert.equal(callback.body.case, "invoke");
    send("result", { outcome: { case: "data", value: new Uint8Array() } }, callback.id);
    assert.equal((await reply(pending, "data")).length, 0);
    const limit = Math.min(watch.streamPolicy.maxOwnerStreams, watch.streamPolicy.maxCallerStreams);
    const remaining = [];
    for (let i = 1; i < limit; i++) {
      const stream = open();
      await reply(stream, "opened");
      remaining.push(stream);
    }
    await reply(open(), "error", "RESOURCE_EXHAUSTED");
    for (const stream of remaining) await reply(send("streamCancel", stream), "ack");
    await reply(send("streamCancel", survivor), "ack");

    // A second operation must not reuse a pending pull's request ID.
    const last = open();
    await reply(last, "opened");
    const pull = send("streamNext", last);
    assert.equal((await receive()).body.case, "invoke");
    send("streamCancel", last, pull);
    assert.equal((await reader.next()).done, true);
    assert.deepEqual(await server.exit, [0, null]);
  });
}
