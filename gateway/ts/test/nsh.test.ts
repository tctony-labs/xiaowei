import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { create, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { EnvelopeSchema, Fixture, PeerFixture } from "proto-desktop-ts";
import { type Frame, FrameSchema, MethodKind } from "proto-gateway-ts";
import { methodRoute } from "../src/binding/index.js";
import { type ErrorCode, GatewayFailure } from "../src/core/protocol.js";
import { DEFAULT_STREAM_POLICY } from "../src/core/stream.js";
import {
  bindClient,
  bindHandlers,
  bindStreamClient,
  connectNsh,
  type NshEndpoint,
} from "../src/nsh/index.js";

function hasCode(code: ErrorCode) {
  return (error: unknown) => error instanceof GatewayFailure && error.detail.code === code;
}

type Body = MessageInitShape<typeof FrameSchema>["body"];

// Model the NSH byte boundary, including the single outstanding receive.
class Native implements NshEndpoint {
  generation = "";
  sent: Frame[] = [];
  closed = 0;
  private frames: Uint8Array[] = [];
  private waiter?: (value: Uint8Array | null) => void;

  async open(hello: Uint8Array) {
    const frame = fromBinary(FrameSchema, hello);
    assert.equal(frame.body.case, "hello");
    assert.equal(frame.version, 1);
    this.generation = frame.generation;
    this.write("", {
      case: "ready",
      value: {
        routes: [
          {
            route: methodRoute(Fixture.method.echo),
            kind: MethodKind.UNARY,
            timeoutMs: 5000,
            maxConcurrency: 2n,
          },
          {
            route: methodRoute(Fixture.method.watch),
            kind: MethodKind.SERVER_STREAMING,
            timeoutMs: 5000,
            maxConcurrency: 2n,
            streamPolicy: DEFAULT_STREAM_POLICY,
          },
        ],
      },
    });
    return this;
  }

  write(id: string, body: Body) {
    const frame = create(FrameSchema, { version: 1, generation: this.generation, id, body });
    const bytes = toBinary(FrameSchema, frame);
    if (this.waiter) {
      this.waiter(bytes);
      this.waiter = undefined;
    } else this.frames.push(bytes);
  }

  send(bytes: Uint8Array) {
    this.sent.push(fromBinary(FrameSchema, bytes));
  }

  async receive() {
    const next = this.frames.shift();
    if (next) return next;
    return new Promise<Uint8Array | null>((resolve) => {
      assert.equal(this.waiter, undefined);
      this.waiter = resolve;
    });
  }

  async close() {
    this.closed++;
    this.waiter?.(null);
  }
}

test("an NSH stream pulls from Rust and cancels only that observer", async () => {
  const native = new Native();
  const gateway = await connectNsh((hello) => native.open(hello));
  try {
    const opening = bindStreamClient(Fixture, gateway.client).watch(create(EnvelopeSchema));
    await setImmediate();
    const [open] = native.sent;
    assert.equal(open.body.case, "streamOpen");
    native.write(open.id, {
      case: "result",
      value: { outcome: { case: "opened", value: DEFAULT_STREAM_POLICY } },
    });
    const stream = await opening;
    const next = stream.next();
    await setImmediate();
    const pull = native.sent[1];
    assert.deepEqual(pull.body, { case: "streamNext", value: open.id });
    native.write(pull.id, {
      case: "result",
      value: { outcome: { case: "data", value: new Uint8Array() } },
    });
    assert.equal((await next).done, false);
    await stream.cancel();
    assert.deepEqual(native.sent.at(-1)?.body, { case: "streamCancel", value: open.id });
    assert.equal(native.closed, 0);
  } finally {
    await gateway.close();
  }
});

test("reverse handlers can await nested calls while another JS invocation is pending", async () => {
  const native = new Native();
  const gateway = await connectNsh(
    (hello) => native.open(hello),
    bindHandlers(PeerFixture, {
      echo(request, client) {
        return bindClient(Fixture, client).echo(request);
      },
    }),
  );
  const original = bindClient(Fixture, gateway.client).echo(create(EnvelopeSchema));
  const payload = toBinary(EnvelopeSchema, create(EnvelopeSchema, { id: 2n ** 63n }));
  native.write("r:1", {
    case: "invoke",
    value: { route: methodRoute(PeerFixture.method.echo), payload },
  });
  await setImmediate();
  const [first, nested] = native.sent;
  assert.notEqual(first.id, nested.id);
  assert.equal(nested.body.case, "invoke");
  assert.deepEqual(nested.body.value.payload, payload);
  native.write(nested.id, { case: "result", value: { outcome: { case: "data", value: payload } } });
  await setImmediate();
  const response = native.sent[2];
  assert.equal(response.id, "r:1");
  assert.equal(response.body.case, "result");
  assert.deepEqual(response.body.value.outcome, { case: "data", value: payload });
  native.write(first.id, {
    case: "result",
    value: { outcome: { case: "data", value: new Uint8Array() } },
  });
  assert.deepEqual(await original, create(EnvelopeSchema));
  await gateway.close();
});

test("cancellation targets one call and stale frames close all remaining calls", async () => {
  const native = new Native();
  const gateway = await connectNsh((hello) => native.open(hello));
  const api = bindClient(Fixture, gateway.client);
  const request = create(EnvelopeSchema);
  const cancelled = api.echo(request);
  cancelled.cancel();
  await assert.rejects(cancelled, hasCode("CANCELLED"));
  assert.deepEqual(native.sent[1].body, { case: "invokeCancel", value: native.sent[0].id });

  const pending = api.echo(request);
  native.generation = "expired";
  native.write(native.sent[2].id, {
    case: "result",
    value: { outcome: { case: "data", value: new Uint8Array() } },
  });
  await assert.rejects(pending, hasCode("OWNER_UNAVAILABLE"));
  await gateway.close();
  assert.equal(native.closed, 1);
});

test("same route cannot be exported by both peers", async () => {
  const native = new Native();
  await assert.rejects(
    connectNsh(
      (hello) => native.open(hello),
      bindHandlers(Fixture, { echo: (request) => request }),
    ),
    hasCode("CONFLICT"),
  );
  assert.equal(native.closed, 1);
});
