import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ChangedSchema, EnvelopeSchema, Fixture, PeerFixture } from "proto-desktop-ts";
import {
  bindClient,
  bindHandlers,
  bindStreamClient,
  methodRoute,
} from "../../src/binding/index.js";
import { decodeInvokeFrame, encodeInvokeFrame } from "../../src/core/invoke-frame.js";
import { GatewayFailure } from "../../src/core/protocol.js";
import { GatewayHost } from "../../src/core/registry.js";
import { attachRustNapi, type RustNapiEndpoint } from "../../src/main/rust-napi.js";
import { checkEventProtocol, checkProtocol } from "../fixtures/protocol.js";

interface FixtureEndpoint extends RustNapiEndpoint {
  fixtureInvoke(route: string, bytes: Buffer): Promise<Buffer | string>;
  fixturePublish(bytes: Buffer): Promise<Buffer | string>;
  fixtureSubscribe(filter: Buffer | null): Promise<Buffer | string>;
  fixtureUnsubscribe(): void;
  fixtureNext(): Promise<Buffer | string>;
  fixtureRelease(): void;
  fixtureStreamUsage(): string;
  fixtureRpcUsage(): number;
}
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../../../../", import.meta.url));
function binary(name: string): string {
  const directory = `${root}target/rust-napi-tests/${name}`;
  return `${directory}/${readdirSync(directory).find((name) => name.endsWith(".node"))}`;
}
const business = require(binary("rust")) as {
  createGatewayFixture(): FixtureEndpoint;
  createGatewayEndpoint(): FixtureEndpoint;
};
const agent = require(binary("agent")) as typeof business;
const echo = methodRoute(Fixture.method.echo);
const peerEcho = methodRoute(PeerFixture.method.echo);
const bytes = (text = "", data = new Uint8Array()) =>
  Buffer.from(
    toBinary(
      EnvelopeSchema,
      create(EnvelopeSchema, { text, id: 0xffffffffffffffffn, blobs: [{ data }] }),
    ),
  );
const changed = (id: bigint) =>
  Buffer.from(toBinary(ChangedSchema, create(ChangedSchema, { value: { id } })));
const read = (reply: Buffer | string) => {
  if (typeof reply === "string") throw new GatewayFailure(JSON.parse(reply));
  return reply;
};
const isCode = (code: string) => (error: unknown) =>
  error instanceof GatewayFailure && error.detail.code === code;
async function attachPair() {
  const host = new GatewayHost();
  const a = business.createGatewayFixture();
  const b = agent.createGatewayFixture();
  const aHandle = await attachRustNapi(host, "a", a);
  const bHandle = await attachRustNapi(host, "b", b);
  return {
    host,
    a,
    b,
    async close() {
      await Promise.all([aHandle.close(), bHandle.close()]);
    },
  };
}

test("two real addons: local hit, bidirectional calls, PB bytes, reentry and concurrency boundary", async () => {
  const { host, a, b, close } = await attachPair();
  try {
    const payload = bytes(
      "",
      Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, i) => i % 256),
    );
    // Own-route fallback is rejected by the host, so success proves local dispatch stayed in Rust.
    assert.deepEqual(read(await a.fixtureInvoke(JSON.stringify(echo), payload)), payload);
    assert.deepEqual(read(await a.fixtureInvoke(JSON.stringify(peerEcho), payload)), payload);
    assert.deepEqual(read(await b.fixtureInvoke(JSON.stringify(echo), payload)), payload);
    const response = read(await a.fixtureInvoke(JSON.stringify(echo), bytes("relay")));
    assert.equal(fromBinary(EnvelopeSchema, response).text, "done");
    const caller = host.client({ caller: "main", trusted: true });
    const typed = bindClient(Fixture, caller);
    assert.equal((await typed.echo(create(EnvelopeSchema, { id: 99n }))).id, 99n);
    const cycle = readError(await a.fixtureInvoke(JSON.stringify(echo), bytes("cycle")));
    assert.ok(["CONCURRENCY_FULL", "TIMEOUT"].includes(cycle));
    assert.equal(
      readError(await a.fixtureInvoke(JSON.stringify(echo), Buffer.from([255]))),
      "INVALID_ARGUMENT",
    );
    assert.equal(
      readError(await a.fixtureInvoke(JSON.stringify({ ...echo, name: "unknown.route" }), bytes())),
      "UNKNOWN_ROUTE",
    );
  } finally {
    await close();
  }
});
function readError(reply: Buffer | string): string {
  assert.equal(typeof reply, "string");
  return JSON.parse(reply as string).code;
}

test("pending Rust napi handler permits independent control calls and close ends pending requests", async () => {
  const { host, a, b, close } = await attachPair();
  try {
    const pending = a.fixtureInvoke(JSON.stringify(echo), bytes("wait"));
    await delay(10);
    a.fixtureRelease();
    assert.equal(fromBinary(EnvelopeSchema, read(await pending)).text, "wait");
    assert.equal(readError(await a.fixtureInvoke(JSON.stringify(echo), bytes("wait"))), "TIMEOUT");
    const stillRunning = a.fixtureInvoke(JSON.stringify(echo), bytes("wait"));
    await delay(10);
    const third = await a.fixtureInvoke(JSON.stringify(echo), bytes());
    assert.equal(readError(third), "CONCURRENCY_FULL");
    await a.close();
    assert.equal(readError(await stillRunning), "OWNER_UNAVAILABLE");
    const caller = host.client({ caller: "main", trusted: true });
    await assert.rejects(caller.invoke(echo, bytes()), isCode("UNKNOWN_ROUTE"));
    a.fixtureRelease();
    a.fixtureRelease();
    // B can still make an independent call after A closes.
    read(await b.fixtureInvoke(JSON.stringify(peerEcho), bytes()));
  } finally {
    await close();
  }
});

test("Rust napi event source → Rust napi subscriber, filter, unsubscribe and owner reconnect", async () => {
  const pair = await attachPair();
  let replacement: FixtureEndpoint | undefined;
  let replacementHandle: Awaited<ReturnType<typeof attachRustNapi>> | undefined;
  try {
    read(
      await pair.b.fixtureSubscribe(
        Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { id: 2n }))),
      ),
    );
    read(await pair.a.fixturePublish(changed(1n)));
    read(await pair.a.fixturePublish(changed(2n)));
    assert.deepEqual(read(await pair.b.fixtureNext()), changed(2n));
    await pair.a.close();
    replacement = business.createGatewayFixture();
    replacementHandle = await attachRustNapi(pair.host, "a", replacement);
    await delay(10);
    read(await replacement.fixturePublish(changed(3n)));
    assert.deepEqual(read(await pair.b.fixtureNext()), changed(3n));
    assert.equal(readError(await pair.a.fixturePublish(changed(9n))), "OWNER_UNAVAILABLE");
    pair.b.fixtureUnsubscribe();
    await delay(10);
    read(await replacement.fixturePublish(changed(4n)));
    assert.equal(readError(await pair.b.fixtureNext()), "TIMEOUT");
  } finally {
    await pair.close();
    await replacementHandle?.close();
  }
});

test("manifest conflicts roll back endpoint; same-name reconnection cannot be closed by stale handle", async () => {
  const host = new GatewayHost();
  const local = host.registerOwner("ts", bindHandlers(Fixture, { echo: (p) => p }));
  const conflict = business.createGatewayFixture();
  await assert.rejects(attachRustNapi(host, "native", conflict), isCode("CONFLICT"));
  assert.equal(
    readError(await conflict.fixtureInvoke(JSON.stringify(echo), bytes())),
    "OWNER_UNAVAILABLE",
  );
  local.close();
  const first = business.createGatewayFixture();
  const old = await attachRustNapi(host, "native", first);
  const duplicate = business.createGatewayFixture();
  await assert.rejects(attachRustNapi(host, "another", duplicate), isCode("CONFLICT"));
  const second = business.createGatewayFixture();
  const current = await attachRustNapi(host, "native", second);
  await old.close();
  read(await second.fixtureInvoke(JSON.stringify(echo), bytes()));
  await current.close();
});

test("source permissions survive Rust napi reentry and cannot be supplied in PB payload", async () => {
  const { host, close } = await attachPair();
  try {
    const restricted = host.client({ caller: "plugin", trusted: false, invoke: [echo.name] });
    await assert.rejects(restricted.invoke(echo, bytes("relay")), isCode("UNAUTHORIZED"));
    const trusted = host.client({ caller: "main", trusted: true });
    read(Buffer.from(await trusted.invoke(echo, bytes("relay"))));
  } finally {
    await close();
  }
});

test("callback Promise rejection, synchronous throw, queue full and callback close are explicit", async () => {
  for (const mode of ["reject", "throw", "pending", "echo"] as const) {
    const endpoint = business.createGatewayEndpoint();
    endpoint.bind(
      (control, payload) => {
        if (mode === "throw") throw new Error("private message");
        if (mode === "reject") return Promise.reject("private message");
        if (mode === "pending") return new Promise(() => {});
        return Promise.resolve(
          JSON.parse(control).operation === "invoke"
            ? Buffer.from(decodeInvokeFrame(payload).payload)
            : payload,
        );
      },
      JSON.stringify({ token: "test", trusted: true }),
    );
    read(await endpoint.activate());
    const calls = Array.from({ length: mode === "echo" ? 512 : 1 }, () =>
      endpoint.fixtureInvoke(JSON.stringify(echo), bytes()),
    );
    if (mode === "pending") await endpoint.close();
    const results = await Promise.all(calls);
    if (mode === "echo") {
      assert.ok(results.some((r) => typeof r === "string" && readError(r) === "CONCURRENCY_FULL"));
      for (const result of results)
        if (typeof result !== "string") assert.deepEqual(result, bytes());
    } else
      for (const result of results) {
        assert.equal(readError(result), mode === "pending" ? "OWNER_UNAVAILABLE" : "HANDLER_ERROR");
      }
    await endpoint.close();
  }
});

test("Rust napi Node child closes explicitly and exits without process.exit or leaked callbacks", () => {
  const script = `
    const native = require(${JSON.stringify(binary("rust"))});
    (async () => {
      const endpoint = native.createGatewayEndpoint();
      endpoint.bind(async (_, bytes) => bytes, JSON.stringify({token:'origin',trusted:true}));
      await endpoint.activate();
      await endpoint.fixtureInvoke(${JSON.stringify(JSON.stringify(echo))}, Buffer.from([0,255]));
      await endpoint.close();
      console.log('closed');
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `;
  const result = spawnSync(process.execPath, ["-e", script], { timeout: 5000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /closed/);
});

test("reservation does not publish early and failed activation preserves the running owner", async () => {
  const host = new GatewayHost();
  const endpoint = business.createGatewayFixture();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delayed = new Proxy(endpoint, {
    get(target, key) {
      if (key === "activate")
        return async () => {
          await gate;
          return target.activate();
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const attaching = attachRustNapi(host, "a", delayed);
  assert.equal(
    (
      await host.invoke(
        (
          await import("../../src/core/registry.js")
        ).createContext({ caller: "main", trusted: true }),
        echo,
        bytes(),
      )
    ).ok,
    false,
  );
  assert.throws(
    () => host.registerOwner("other", bindHandlers(Fixture, { echo: (p) => p })),
    isCode("CONFLICT"),
  );
  assert.equal(
    readError(await endpoint.fixtureInvoke(JSON.stringify(echo), bytes())),
    "OWNER_UNAVAILABLE",
  );
  release();
  const handle = await attaching;
  const replacement = business.createGatewayFixture();
  const broken = new Proxy(replacement, {
    get(target, key) {
      if (key === "activate")
        return async () =>
          JSON.stringify({ code: "HANDLER_ERROR", message: "test activation failure" });
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(attachRustNapi(host, "a", broken), isCode("HANDLER_ERROR"));
  read(await endpoint.fixtureInvoke(JSON.stringify(echo), bytes()));
  assert.equal(
    readError(await replacement.fixtureInvoke(JSON.stringify(echo), bytes())),
    "OWNER_UNAVAILABLE",
  );
  await handle.close();
});

test("native activation calls dependencies before publishing routes", async () => {
  const host = new GatewayHost();
  const peer = host.registerOwner(
    "peer",
    bindHandlers(PeerFixture, { echo: (request) => request }),
  );
  const endpoint = business.createGatewayFixture();
  let initialized = false;
  const initializing = new Proxy(endpoint, {
    get(target, key) {
      if (key === "activate")
        return async () => {
          const activated = await target.activate();
          const response = read(
            await target.fixtureInvoke(JSON.stringify(peerEcho), bytes("init")),
          );
          assert.equal(fromBinary(EnvelopeSchema, response).text, "init");
          const api = bindClient(Fixture, host.client({ caller: "test", trusted: true }));
          await assert.rejects(api.echo(create(EnvelopeSchema)), isCode("UNKNOWN_ROUTE"));
          initialized = true;
          return activated;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const attached = await attachRustNapi(host, "initializing", initializing);
  assert.ok(initialized);
  await attached.close();
  peer.close();
});

test("Rust napi subscriber can precede source registration; Ordered burst is delivered once", async () => {
  const host = new GatewayHost();
  const b = agent.createGatewayFixture();
  const subscriber = await attachRustNapi(host, "b", b);
  let source: Awaited<ReturnType<typeof attachRustNapi>> | undefined;
  try {
    read(await b.fixtureSubscribe(null));
    const a = business.createGatewayFixture();
    source = await attachRustNapi(host, "a", a);
    await delay(10);
    for (let id = 0; id < 256; id++) read(await a.fixturePublish(changed(BigInt(id))));
    for (let id = 0; id < 256; id++)
      assert.deepEqual(read(await b.fixtureNext()), changed(BigInt(id)));
  } finally {
    await source?.close();
    await subscriber.close();
  }
});

test("worker environment shutdown settles Rust napi pending work without retaining the process", () => {
  const workerScript = `
    const { parentPort } = require('node:worker_threads');
    const native = require(${JSON.stringify(binary("rust"))});
    (async () => {
      const endpoint = native.createGatewayEndpoint();
      endpoint.bind(() => new Promise(() => {}), JSON.stringify({token:'origin',trusted:true}));
      await endpoint.activate();
      endpoint.fixtureInvoke(${JSON.stringify(JSON.stringify(echo))}, Buffer.from([0,255]));
      parentPort.postMessage('pending');
    })();
  `;
  const script = `
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(${JSON.stringify(workerScript)}, { eval: true });
    worker.once('message', async () => { await worker.terminate(); console.log('terminated'); });
  `;
  const result = spawnSync(process.execPath, ["-e", script], { timeout: 5000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /terminated/);
});

test("Rust napi streams: typed bytes, empty/end/error, Rust local and A-main-B pull", async () => {
  const { host, a, close } = await attachPair();
  try {
    const client = bindStreamClient(Fixture, host.client({ caller: "streams", trusted: true }));
    const payload = create(EnvelopeSchema, {
      id: 4n,
      blobs: [{ data: Uint8Array.of(0, 128, 255) }],
    });
    const stream = await client.watch(payload);
    const ids: bigint[] = [];
    for await (const chunk of stream) {
      assert.ok(chunk.value);
      ids.push(chunk.value.id);
      assert.deepEqual(new Uint8Array(chunk.value.blobs[0].data), payload.blobs[0].data);
    }
    assert.deepEqual(ids, [0n, 1n, 2n, 3n]);
    assert.equal((await stream.next()).done, true);
    assert.equal((await (await client.watch(create(EnvelopeSchema))).next()).done, true);
    await assert.rejects(client.watch(create(EnvelopeSchema, { text: "openfail" })), /open failed/);
    const failed = await client.watch(create(EnvelopeSchema, { text: "fail", id: 3n }));
    await failed.next();
    await assert.rejects(failed.next(), /stream failed/);
    for (const text of ["stream-local", "stream-relay"]) {
      const response = read(
        await a.fixtureInvoke(
          JSON.stringify(echo),
          Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { text, id: 3n }))),
        ),
      );
      assert.equal(fromBinary(EnvelopeSchema, response).id, 2n);
    }
  } finally {
    await close();
  }
});

test("Rust napi streams: pending open/next cancellation, caller ownership and owner replacement", async () => {
  const { host, a, close } = await attachPair();
  const client = bindStreamClient(Fixture, host.client({ caller: "streams", trusted: true }));
  try {
    const abort = new AbortController();
    const opening = client.watch(create(EnvelopeSchema, { text: "openwait", id: 1n }), {
      signal: abort.signal,
    });
    await delay(5);
    abort.abort();
    await assert.rejects(opening, isCode("CANCELLED"));
    const stream = await client.watch(create(EnvelopeSchema, { text: "wait", id: 1n }));
    const pending = assert.rejects(stream.next(), isCode("CANCELLED"));
    await delay(5);
    await assert.rejects(stream.next(), isCode("CONCURRENCY_FULL"));
    await stream.cancel();
    await pending;
    await stream.cancel();
    const old = await client.watch(create(EnvelopeSchema, { id: 2n }));
    const replacement = await attachRustNapi(host, "a", business.createGatewayFixture());
    await assert.rejects(old.next(), isCode("OWNER_UNAVAILABLE"));
    await replacement.close();
    // Stream IDs address a caller-owned handle; knowing one cannot authorize another caller.
    const own = JSON.stringify({ token: "own", trusted: true });
    const other = JSON.stringify({ token: "other", trusted: true });
    const endpoint = business.createGatewayFixture();
    endpoint.bind(async () => Buffer.alloc(0), own);
    read(await endpoint.activate());
    const control = (operation: string) =>
      JSON.stringify({
        version: 3,
        operation,
        streamId: "test-handle",
        route: methodRoute(Fixture.method.watch),
      });
    read(
      await endpoint.streamControl(
        control("stream.open"),
        Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { id: 1n }))),
        own,
      ),
    );
    assert.equal(
      readError(await endpoint.streamControl(control("stream.next"), Buffer.alloc(0), other)),
      "UNAUTHORIZED",
    );
    assert.equal(
      readError(await endpoint.streamControl(control("stream.cancel"), Buffer.alloc(0), other)),
      "UNAUTHORIZED",
    );
    read(await endpoint.streamControl(control("stream.cancel"), Buffer.alloc(0), own));
    read(await endpoint.close());
    a.fixtureRelease();
  } finally {
    await close();
  }
});

test("Rust napi stream backpressure reaches B and nested cancel releases the actual producer", async () => {
  const { host, a, b, close } = await attachPair();
  try {
    const client = bindStreamClient(Fixture, host.client({ caller: "consumer", trusted: true }));
    const restricted = bindStreamClient(
      Fixture,
      host.client({
        caller: "restricted",
        trusted: false,
        invoke: [methodRoute(Fixture.method.watch).name],
      }),
    );
    await assert.rejects(
      restricted.watch(create(EnvelopeSchema, { text: "relay-chunks", id: 1n })),
      isCode("UNAUTHORIZED"),
    );
    const stream = await client.watch(create(EnvelopeSchema, { text: "relay-chunks", id: 100n }));
    assert.deepEqual(JSON.parse(b.fixtureStreamUsage()), { active: 1, polls: 0 });
    await stream.next();
    await delay(10);
    assert.deepEqual(JSON.parse(b.fixtureStreamUsage()), { active: 1, polls: 1 });
    await stream.cancel();
    for (let i = 0; i < 100 && JSON.parse(b.fixtureStreamUsage()).active; i++) await delay(2);
    assert.equal(JSON.parse(b.fixtureStreamUsage()).active, 0);
    assert.equal(JSON.parse(a.fixtureStreamUsage()).active, 0);
    const blocked = await client.watch(create(EnvelopeSchema, { text: "relay-wait", id: 100n }));
    const pending = assert.rejects(blocked.next(), isCode("CANCELLED"));
    await delay(5);
    host.cleanupCaller("consumer");
    await pending;
    for (let i = 0; i < 100 && JSON.parse(b.fixtureStreamUsage()).active; i++) await delay(2);
    assert.equal(JSON.parse(b.fixtureStreamUsage()).active, 0);
  } finally {
    await close();
  }
});

test("Rust napi stream teardown and late cancelled open cannot overwrite a reused handle", async () => {
  const endpoint = business.createGatewayFixture();
  const context = JSON.stringify({ token: "owner", trusted: true });
  endpoint.bind(async () => Buffer.alloc(0), context);
  read(await endpoint.activate());
  const control = (operation: string) =>
    JSON.stringify({
      version: 3,
      operation,
      streamId: "reused",
      route: methodRoute(Fixture.method.watch),
    });
  try {
    const pending = endpoint.streamControl(
      control("stream.open"),
      Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { text: "openwait", id: 1n }))),
      context,
    );
    await delay(2);
    read(await endpoint.streamControl(control("stream.cancel"), Buffer.alloc(0), context));
    const replacement = endpoint.streamControl(
      control("stream.open"),
      Buffer.from(toBinary(EnvelopeSchema, create(EnvelopeSchema, { id: 1n }))),
      context,
    );
    assert.equal(typeof (await pending), "string");
    read(await replacement);
    assert.equal(
      read(await endpoint.streamControl(control("stream.next"), Buffer.alloc(0), context))[0],
      1,
    );
  } finally {
    read(await endpoint.close());
  }
  const metadata = JSON.stringify({
    version: 3,
    operation: "stream.open",
    streamId: "pending",
    route: methodRoute(Fixture.method.watch),
  });
  const payload = [...toBinary(EnvelopeSchema, create(EnvelopeSchema, { text: "wait", id: 1n }))];
  const worker = `
    const { parentPort } = require('node:worker_threads');
    const endpoint = require(${JSON.stringify(binary("rust"))}).createGatewayFixture();
    const context = ${JSON.stringify(context)};
    endpoint.bind(async () => Buffer.alloc(0), context);
    (async () => {
      await endpoint.activate();
      await endpoint.streamControl(${JSON.stringify(metadata)}, Buffer.from(${JSON.stringify(payload)}), context);
      const next = JSON.parse(${JSON.stringify(metadata)}); next.operation = 'stream.next';
      endpoint.streamControl(JSON.stringify(next), Buffer.alloc(0), context);
      parentPort.postMessage('pending');
    })();
  `;
  const script = `
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(${JSON.stringify(worker)}, { eval: true });
    worker.once('message', async () => { await worker.terminate(); console.log('terminated'); });
  `;
  const result = spawnSync(process.execPath, ["-e", script], { timeout: 5000, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /terminated/);
});

async function waitForRpcUsage(endpoint: FixtureEndpoint, count: number) {
  const deadline = performance.now() + 5000;
  while (endpoint.fixtureRpcUsage() !== count) {
    assert.ok(performance.now() < deadline, "native RPC work did not reach expected state");
    await delay(1);
  }
}

test("unary cancellation reaches native work without releasing admission early", async () => {
  const { host, a, close } = await attachPair();
  try {
    const client = host.client({ caller: "cancel-test", trusted: true });
    const rpc = client.invoke(echo, bytes("wait"));
    const rejected = assert.rejects(rpc, isCode("CANCELLED"));
    await waitForRpcUsage(a, 1);
    rpc.cancel();
    await rejected;
    const second = client.invoke(echo, bytes("wait"));
    const secondRejected = assert.rejects(second, isCode("CANCELLED"));
    await waitForRpcUsage(a, 2);
    second.cancel();
    await secondRejected;
    await assert.rejects(client.invoke(echo, bytes()), isCode("CONCURRENCY_FULL"));
    a.fixtureRelease();
    a.fixtureRelease();
    await waitForRpcUsage(a, 0);
    assert.deepEqual(await client.invoke(echo, bytes()), bytes());
    await assert.rejects(rpc, isCode("CANCELLED"));

    const meta = JSON.stringify({ token: "owner", trusted: true });
    const control = (operation: string) =>
      JSON.stringify({ version: 3, operation, rpcId: "immediate", route: echo });
    const immediate = a.rpcControl(
      control("invoke"),
      Buffer.from(encodeInvokeFrame(bytes("wait"))),
      meta,
    );
    const stranger = JSON.stringify({ token: "other-caller", trusted: true });
    assert.equal(
      readError(await a.rpcControl(control("invoke.cancel"), Buffer.alloc(0), stranger)),
      "UNAUTHORIZED",
    );
    read(await a.rpcControl(control("invoke.cancel"), Buffer.alloc(0), meta));
    assert.equal(readError(await immediate), "CANCELLED");
    // If Tokio admitted the handler before JS cancellation, its work is still held until release.
    a.fixtureRelease();
    await waitForRpcUsage(a, 0);
  } finally {
    a.fixtureRelease();
    a.fixtureRelease();
    await close();
  }
});

test("unary cancellation crosses Rust reentry back to main with the original caller", async () => {
  const host = new GatewayHost();
  const native = business.createGatewayFixture();
  const handle = await attachRustNapi(host, "native", native);
  let started!: () => void;
  let stop!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const aborted = new Promise<void>((resolve) => {
    stop = resolve;
  });
  host.registerOwner(
    "peer",
    bindHandlers(PeerFixture, {
      echo: async (request, client) => {
        const signal = client.cancellation();
        started();
        signal.addEventListener("abort", stop, { once: true });
        await aborted;
        return request;
      },
    }),
  );
  try {
    const rpc = host.client({ caller: "main", trusted: true }).invoke(echo, bytes("cancel-relay"));
    const rejected = assert.rejects(rpc, isCode("CANCELLED"));
    await entered;
    rpc.cancel();
    await Promise.all([rejected, aborted]);
    await waitForRpcUsage(native, 0);
  } finally {
    stop();
    await handle.close();
  }
});

test("service options cross napi in both directions without changing business bytes", async () => {
  const host = new GatewayHost();
  const native = business.createGatewayFixture();
  const attached = await attachRustNapi(host, "options-native", native);
  const local = host.registerOwner(
    "options-main",
    bindHandlers(
      PeerFixture,
      {
        echo(request, client) {
          return create(EnvelopeSchema, {
            ...request,
            id: client.options(EnvelopeSchema)?.id ?? request.id,
          });
        },
      },
      { optionsSchema: EnvelopeSchema },
    ),
  );
  const api = bindClient(Fixture, host.client({ caller: "options-test", trusted: true }), {
    optionsSchema: EnvelopeSchema,
  });
  try {
    assert.equal(
      (await api.echo(create(EnvelopeSchema, { text: "options", id: 1n }), { id: 77n })).id,
      77n,
    );
    assert.equal(
      (await api.echo(create(EnvelopeSchema, { text: "options-relay", id: 1n }), { id: 88n })).id,
      88n,
    );
  } finally {
    local.close();
    await attached.close();
  }
});

test("Gateway v1 messages preserve Rust napi calls and events", { timeout: 10000 }, async () => {
  const host = new GatewayHost();
  const native = business.createGatewayFixture();
  const handle = await attachRustNapi(host, "compat", native);
  const client = host.client({ caller: "test", trusted: true });
  try {
    await checkProtocol(client, handle.manifest);
    await checkEventProtocol(client, async (bytes) => {
      read(await native.fixturePublish(Buffer.from(bytes)));
    });
  } finally {
    await handle.close();
  }
});
