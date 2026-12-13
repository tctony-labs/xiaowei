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
    test(`UDS ${listener} listens, ${dialer} connects and answers nested calls`, {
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
    for (const scenario of ["version", "missing", "schema", "options", "valid"]) {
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
      const exported = hello.body.value.routes[0];
      const route = { ...exported.route, name: "testing.PeerFixture.Echo" };
      const peer = { ...exported, route };
      if (scenario === "schema") route.output = "testing.Changed";
      if (scenario === "options") peer.optionsSchema = "testing.Envelope";
      const routes = scenario === "missing" ? [] : [peer];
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
