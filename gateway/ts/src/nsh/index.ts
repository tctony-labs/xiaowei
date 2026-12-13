import { create, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { type Frame, FrameSchema, type Manifest, MethodKind } from "proto-gateway-ts";
import type { Client } from "../core/client.js";
import {
  type ErrorCode,
  failure,
  GatewayFailure,
  invalid,
  type Result,
  success,
} from "../core/protocol.js";
import { createContext, GatewayHost, type Registration } from "../core/registry.js";

export { bindClient, bindHandlers, type ServiceClient } from "../binding/index.js";

/** The sole NSH binding. One Uint8Array carries exactly one Gateway v1 frame. */
export interface NshEndpoint {
  send(bytes: Uint8Array): void;
  receive(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

type Body = MessageInitShape<typeof FrameSchema>["body"];
type Reply = (result: Result<Uint8Array>) => void;

function registrations(manifest: Manifest): Registration[] {
  if (manifest.events.length) invalid("NSH only supports unary services");
  return manifest.routes.map((entry) => {
    if (!entry.route || entry.kind !== MethodKind.UNARY || entry.streamPolicy) {
      invalid("invalid NSH registration");
    }
    return {
      route: { ...entry.route, kind: "unary" },
      timeoutMs: entry.timeoutMs,
      maxConcurrency: Number(entry.maxConcurrency),
      optionsSchema: entry.optionsSchema,
    };
  });
}

/** One pair of trusted, app-owned registries per surface. No caller metadata on the wire. */
export async function connectNsh(
  open: (hello: Uint8Array) => Promise<NshEndpoint>,
  handlers: readonly Registration[] = [],
): Promise<{ client: Client; close(): Promise<void> }> {
  const generation = crypto.randomUUID();
  const host = new GatewayHost();
  const local = host.registerOwner("tsx", handlers);
  const context = createContext({ caller: "rust", trusted: true });
  const pending = new Map<string, Reply>();
  const inbound = new Map<string, AbortController>();
  let sequence = 0;
  let closing: Promise<void> | undefined;
  const nextId = () => `t:${++sequence}`;

  function encode(id: string, body: Body) {
    return toBinary(FrameSchema, create(FrameSchema, { version: 1, generation, id, body }));
  }

  const routes = local.manifest.routes.map((route) => {
    if (route.kind !== "unary") invalid("NSH only supports unary services");
    return {
      route,
      kind: MethodKind.UNARY,
      timeoutMs: route.timeoutMs,
      maxConcurrency: BigInt(route.maxConcurrency),
      optionsSchema: route.optionsSchema,
    };
  });
  const endpoint = await open(encode("", { case: "hello", value: { routes } }));

  function decode(bytes: Uint8Array) {
    const frame = fromBinary(FrameSchema, bytes);
    if (frame.version !== 1 || frame.generation !== generation) invalid("invalid NSH session");
    return frame;
  }

  const remote = await registerRemote();
  async function registerRemote() {
    try {
      const bytes = await endpoint.receive();
      if (!bytes) invalid("missing NSH manifest");
      const ready = decode(bytes);
      if (ready.id || ready.body.case !== "ready") invalid("expected NSH ready");
      return host.registerOwner(
        "rust",
        registrations(ready.body.value),
        [],
        (route, payload, _context, signal, serviceOptions) => {
          if (closing) return Promise.resolve(failure("OWNER_UNAVAILABLE", "NSH closed"));
          if (pending.size >= 256) return Promise.resolve(failure("CONCURRENCY_FULL", "NSH busy"));
          const id = nextId();
          return new Promise<Result<Uint8Array>>((resolve) => {
            const abort = () => {
              if (!pending.delete(id)) return;
              resolve(failure("CANCELLED", "RPC cancelled"));
              send(nextId(), { case: "invokeCancel", value: id });
            };
            pending.set(id, (result) => {
              signal?.removeEventListener("abort", abort);
              resolve(result);
            });
            signal?.addEventListener("abort", abort, { once: true });
            send(id, { case: "invoke", value: { route, payload, serviceOptions } });
          });
        },
      );
    } catch (error) {
      local.close();
      await endpoint.close();
      throw error;
    }
  }

  function close() {
    if (closing) return closing;
    closing = endpoint.close();
    for (const finish of pending.values()) finish(failure("OWNER_UNAVAILABLE", "NSH closed"));
    pending.clear();
    remote.close();
    local.close();
    inbound.clear();
    return closing;
  }

  function disconnect() {
    if (closing) return;
    console.warn("NSH Gateway disconnected");
    void close().catch(() => console.warn("NSH Gateway cleanup failed"));
  }

  function send(id: string, body: Body) {
    if (closing) return;
    try {
      endpoint.send(encode(id, body));
    } catch {
      disconnect();
    }
  }

  function accept({ id, body }: Frame) {
    if (!id) invalid("missing NSH request ID");
    if (body.case === "result") {
      const finish = pending.get(id);
      if (!finish) return;
      const outcome = body.value.outcome;
      if (outcome.case === "data") finish(success(outcome.value));
      else if (outcome.case === "error") {
        finish(failure(outcome.value.code as ErrorCode, outcome.value.message));
      } else invalid("expected unary response");
      pending.delete(id);
      return;
    }
    if (body.case === "invokeCancel") {
      inbound.get(body.value)?.abort();
      send(id, { case: "result", value: { outcome: { case: "ack", value: {} } } });
      return;
    }
    if (body.case !== "invoke" || !body.value.route || inbound.has(id)) {
      invalid("invalid NSH invocation");
    }
    const controller = new AbortController();
    inbound.set(id, controller);
    // Do not await here. A JS handler can call Rust again before replying.
    void local
      .dispatchLocal(
        { ...body.value.route, kind: "unary" },
        body.value.payload,
        context,
        controller.signal,
        body.value.serviceOptions,
      )
      .then((result) => {
        inbound.delete(id);
        const outcome = result.ok
          ? { case: "data" as const, value: result.value }
          : { case: "error" as const, value: result.error };
        send(id, { case: "result", value: { outcome } });
      })
      .catch(disconnect);
  }

  async function receive() {
    while (!closing) {
      const bytes = await endpoint.receive();
      if (closing) return;
      if (!bytes) throw new GatewayFailure({ code: "OWNER_UNAVAILABLE", message: "NSH closed" });
      accept(decode(bytes));
    }
  }
  void receive().catch(disconnect);
  return { client: host.client({ caller: "tsx", trusted: true }), close };
}
