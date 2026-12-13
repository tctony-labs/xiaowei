// Exercise the new PB representation at the public Client boundary only.
// Each adapter still owns its native handles, IDs, authorization and message framing.
import assert from "node:assert/strict";
import { create, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { ChangedSchema, EnvelopeSchema, Fixture } from "proto-desktop-ts";
import { EventBackpressure, FrameSchema, MethodKind, type ResultSchema } from "proto-gateway-ts";
import { methodRoute } from "../../src/binding/index.js";
import type { Client } from "../../src/core/client.js";
import { GatewayFailure, type Manifest } from "../../src/core/protocol.js";
import { streamPolicy } from "../../src/core/stream.js";

type Body = MessageInitShape<typeof FrameSchema>["body"];

function roundTrip(id: string, body: Body) {
  const frame = create(FrameSchema, { version: 1, generation: "compat", id, body });
  const decoded = fromBinary(FrameSchema, toBinary(FrameSchema, frame));
  assert.deepEqual(decoded, frame);
  return decoded;
}

const policies = {
  ordered: EventBackpressure.ORDERED,
  coalesce: EventBackpressure.COALESCE,
  drop: EventBackpressure.DROP,
};

function checkManifest(manifest: Manifest) {
  const routes = manifest.routes.map((entry) => {
    const { name, input, output, controlVersion, contractVersion } = entry;
    const streaming = entry.kind === "serverStreaming";
    return {
      route: { name, input, output, controlVersion, contractVersion },
      kind: streaming ? MethodKind.SERVER_STREAMING : MethodKind.UNARY,
      timeoutMs: entry.timeoutMs,
      maxConcurrency: BigInt(entry.maxConcurrency),
      optionsSchema: entry.optionsSchema,
      // Workers include default stream limits even on unary registrations.
      streamPolicy: streaming ? streamPolicy(entry.streamPolicy) : undefined,
    };
  });
  const events = manifest.events.map(({ name, policy }) => ({ name, policy: policies[policy] }));
  const ready = roundTrip("", { case: "ready", value: { routes, events } }).body;
  assert.equal(ready.case, "ready");

  const echoName = methodRoute(Fixture.method.echo).name;
  const echo = ready.value.routes.find((r) => r.route?.name === echoName);
  const watchName = methodRoute(Fixture.method.watch).name;
  const watch = ready.value.routes.find((r) => r.route?.name === watchName);
  assert.ok(echo?.route && watch?.route);
  assert.equal(echo.kind, MethodKind.UNARY);
  assert.equal(echo.optionsSchema, EnvelopeSchema.typeName);
  assert.equal(echo.streamPolicy, undefined);
  assert.equal(watch.kind, MethodKind.SERVER_STREAMING);
  assert.ok(watch.streamPolicy);
  return { echo: echo.route, watch: watch.route, policy: watch.streamPolicy };
}

function result(id: string, outcome: MessageInitShape<typeof ResultSchema>["outcome"]) {
  const body = roundTrip(id, { case: "result", value: { outcome } }).body;
  assert.equal(body.case, "result");
  return body.value.outcome;
}

function envelope(id: bigint, text = "") {
  return toBinary(EnvelopeSchema, create(EnvelopeSchema, { id, text }));
}

export async function checkProtocol(client: Client, manifest: Manifest) {
  const { echo, watch, policy } = checkManifest(manifest);
  const payload = envelope(7n, "options");
  const options = [undefined, new Uint8Array(), envelope(99n)];
  for (const [index, serviceOptions] of options.entries()) {
    const id = `l:${index + 1}`;
    const { body } = roundTrip(id, {
      case: "invoke",
      value: { route: echo, payload, serviceOptions },
    });
    assert.equal(body.case, "invoke");
    const call = body.value;
    assert.ok(call.route);
    const route = { ...call.route, kind: "unary" as const };
    const response = await client.invoke(route, call.payload, call.serviceOptions);
    const reply = result(id, { case: "data", value: new Uint8Array(response) });
    assert.equal(reply.case, "data");
    assert.equal(fromBinary(EnvelopeSchema, reply.value).id, [7n, 0n, 99n][index]);
  }

  const open = roundTrip("l:4", {
    case: "streamOpen",
    value: { route: watch, payload: envelope(1n) },
  });
  assert.equal(open.body.case, "streamOpen");
  assert.ok(open.body.value.route);
  const route = { ...open.body.value.route, kind: "serverStreaming" as const };
  const stream = await client.stream(route, open.body.value.payload);
  const opened = result(open.id, { case: "opened", value: stream.policy });
  assert.equal(opened.case, "opened");
  assert.deepEqual(opened.value, policy);

  const next = roundTrip("l:5", { case: "streamNext", value: open.id });
  assert.equal(next.body.value, open.id);
  const chunk = await stream.next();
  assert.equal(chunk.done, false);
  const data = result(next.id, { case: "data", value: new Uint8Array(chunk.value) });
  assert.equal(data.case, "data");
  assert.equal(fromBinary(ChangedSchema, data.value).value?.id, 0n);
  assert.equal((await stream.next()).done, true);
  assert.equal(result("l:6", { case: "done", value: {} }).case, "done");

  const incompatible = { ...route, contractVersion: route.contractVersion + 1 };
  await assert.rejects(client.stream(incompatible, new Uint8Array()), (error) => {
    assert.ok(error instanceof GatewayFailure);
    const failure = result("l:7", { case: "error", value: error.detail });
    assert.equal(failure.case, "error");
    assert.equal(failure.value.code, "INCOMPATIBLE");
    assert.equal(failure.value.message, error.message);
    return true;
  });

  const second = roundTrip("l:8", open.body);
  assert.equal(second.body.case, "streamOpen");
  const cancellable = await client.stream(route, second.body.value.payload);
  const cancel = roundTrip("l:9", { case: "streamCancel", value: second.id });
  assert.equal(cancel.body.value, second.id);
  await cancellable.cancel();
  await assert.rejects(cancellable.next(), /cancelled/);

  const invoke = roundTrip("l:10", { case: "invoke", value: { route: echo, payload } });
  assert.equal(invoke.body.case, "invoke");
  const rpc = client.invoke({ ...echo, kind: "unary" }, invoke.body.value.payload);
  const stop = roundTrip("l:11", { case: "invokeCancel", value: invoke.id });
  assert.equal(stop.body.value, invoke.id);
  rpc.cancel();
  await assert.rejects(rpc, /cancelled/);
}

export async function checkEventProtocol(
  client: Client,
  publish: (bytes: Uint8Array) => void | Promise<void>,
) {
  const request = roundTrip("l:12", {
    case: "subscribe",
    value: { event: ChangedSchema.typeName, filter: envelope(2n), persistent: true },
  });
  assert.equal(request.body.case, "subscribe");
  const { event, filter, persistent } = request.body.value;
  let receive!: (bytes: Uint8Array) => void;
  const delivery = new Promise<Uint8Array>((resolve) => {
    receive = resolve;
  });
  const subscription = await client.subscribe(event, filter, receive, persistent);
  try {
    for (const id of [1n, 2n]) {
      await publish(toBinary(ChangedSchema, create(ChangedSchema, { value: { id } })));
    }
    const { body } = roundTrip("d:1", {
      case: "deliver",
      value: { subscriptionId: request.id, payload: new Uint8Array(await delivery) },
    });
    assert.equal(body.case, "deliver");
    assert.equal(fromBinary(ChangedSchema, body.value.payload).value?.id, 2n);
    assert.equal(
      roundTrip("l:13", { case: "unsubscribe", value: request.id }).body.value,
      body.value.subscriptionId,
    );
  } finally {
    subscription.close();
  }
}
