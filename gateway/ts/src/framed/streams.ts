import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  Call,
  FrameSchema,
  StreamPolicy as Policy,
  Result as WireResult,
} from "proto-gateway-ts";
import { GatewayFailure, invalid, type Route } from "../core/protocol.js";
import type { CallContext, GatewayHost, OwnerHandle } from "../core/registry.js";
import {
  openStream,
  type ResponseStream,
  type StreamOptions,
  type StreamPolicy,
  streamError,
  streamPolicy,
} from "../core/stream.js";

export type Body = MessageInitShape<typeof FrameSchema>["body"];
export type Outcome = WireResult["outcome"];

export function checkedPolicy(value?: Partial<StreamPolicy>): StreamPolicy {
  const policy = streamPolicy(value);
  if (policy.maxChunkBytes > 8 << 20) invalid("chunk limit exceeds transport limit");
  return policy;
}

// Strip protobuf metadata before handing the policy to the core's numeric validator.
export function decodePolicy(value: Policy) {
  const { $typeName, $unknown, ...fields } = value;
  return checkedPolicy(fields);
}

interface Transport {
  nextId(): string;
  send(id: string, body: Body): void;
  request(id: string, body: Body, timeoutMs: number, signal?: AbortSignal): Promise<Outcome>;
}

export function openRemote(
  transport: Transport,
  route: Route,
  payload: Uint8Array,
  policy: StreamPolicy,
  options: StreamOptions,
) {
  if (payload.length > 8 << 20) throw streamError("RESOURCE_EXHAUSTED", "request too large");
  const id = transport.nextId();
  return openStream(
    async (signal) => {
      let active = true;
      signal.addEventListener(
        "abort",
        () => {
          if (active) transport.send(transport.nextId(), { case: "streamCancel", value: id });
        },
        { once: true },
      );
      const opened = await transport.request(
        id,
        { case: "streamOpen", value: { route, payload } },
        policy.openTimeoutMs,
        signal,
      );
      if (opened.case !== "opened") invalid("expected opened");
      const actual = decodePolicy(opened.value);
      for (const key of Object.keys(policy) as (keyof StreamPolicy)[]) {
        if (actual[key] !== policy[key]) invalid("stream policy changed");
      }
      return {
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            const item = await transport.request(
              transport.nextId(),
              { case: "streamNext", value: id },
              policy.producerIdleMs,
              signal,
            );
            if (item.case === "done") {
              active = false;
              return;
            }
            if (item.case !== "data") invalid("expected stream result");
            yield item.value;
          }
        },
      };
    },
    policy,
    options,
  );
}

interface Producer {
  controller: AbortController;
  stream?: ResponseStream<Uint8Array>;
  busy: boolean;
}

export function localStreams(
  host: GatewayHost,
  local: OwnerHandle,
  context: CallContext,
  send: Transport["send"],
) {
  const producers = new Map<string, Producer>();
  const pulls = new Set<string>();

  function fail(id: string, error: unknown) {
    const value =
      error instanceof GatewayFailure
        ? error.detail
        : { code: "HANDLER_ERROR", message: "stream handler failed" };
    send(id, { case: "result", value: { outcome: { case: "error", value } } });
  }

  async function open(id: string, call: Call) {
    const controller = new AbortController();
    const producer: Producer = { controller, busy: true };
    producers.set(id, producer);
    try {
      if (call.contextRef.length) throw streamError("UNAUTHORIZED", "unknown context");
      if (call.serviceOptions !== undefined) invalid("unexpected stream options");
      if (call.payload.length > 8 << 20)
        throw streamError("RESOURCE_EXHAUSTED", "request too large");
      // Never route an inbound open back to the remote owner.
      const route = call.route;
      if (!route || !local.manifest.routes.some((r) => r.name === route.name)) {
        throw streamError("UNKNOWN_ROUTE", "stream not registered");
      }
      const target = { ...route, kind: "serverStreaming" as const };
      host.executionPolicy(context, target);
      const stream = await host.stream(context, target, call.payload, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) throw streamError("CANCELLED", "stream cancelled");
      producer.stream = stream;
      producer.busy = false;
      void stream.closed.then(() => producers.delete(id));
      send(id, { case: "result", value: { outcome: { case: "opened", value: stream.policy } } });
    } catch (error) {
      producers.delete(id);
      fail(id, error);
    }
  }

  async function next(id: string, target: string) {
    const producer = producers.get(target);
    if (!producer) return fail(id, streamError("NOT_FOUND", "stream not found"));
    if (producer.busy || !producer.stream) {
      return fail(id, streamError("CONFLICT", "one pending next per stream"));
    }
    producer.busy = true;
    pulls.add(id);
    try {
      const item = await producer.stream.next();
      if (item.done) producers.delete(target);
      producer.busy = false;
      const outcome = item.done
        ? { case: "done" as const, value: {} }
        : { case: "data" as const, value: item.value };
      send(id, { case: "result", value: { outcome } });
    } catch (error) {
      producers.delete(target);
      fail(id, error);
    } finally {
      pulls.delete(id);
    }
  }

  function cancel(target: string) {
    producers.get(target)?.controller.abort();
    producers.delete(target);
  }

  function close() {
    for (const stream of producers.values()) stream.controller.abort();
    producers.clear();
  }

  return { open, next, cancel, close, has: (id: string) => producers.has(id) || pulls.has(id) };
}
