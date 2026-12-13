import { create, fromBinary, type MessageInitShape, toBinary } from "@bufbuild/protobuf";
import { type Frame, FrameSchema, type Manifest, MethodKind } from "proto-gateway-ts";
import type { Client } from "../core/client.js";
import {
  accepts,
  type ErrorCode,
  failure,
  GatewayFailure,
  invalid,
  type Result,
  type Route,
  success,
} from "../core/protocol.js";
import {
  createContext,
  GatewayHost,
  type Permissions,
  type Registration,
} from "../core/registry.js";

export interface FrameEndpoint {
  send(bytes: Uint8Array): void;
  receive(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

type Body = MessageInitShape<typeof FrameSchema>["body"];
type Reply = (result: Result<Uint8Array>) => void;

function registrations(manifest: Manifest): Registration[] {
  if (manifest.events.length) invalid("Gateway session only supports unary services");
  return manifest.routes.map((entry) => {
    if (!entry.route || entry.kind !== MethodKind.UNARY || entry.streamPolicy) {
      invalid("invalid Gateway registration");
    }
    return {
      route: { ...entry.route, kind: "unary" },
      timeoutMs: entry.timeoutMs,
      maxConcurrency: Number(entry.maxConcurrency),
      optionsSchema: entry.optionsSchema,
    };
  });
}

export interface Services {
  handlers: readonly Registration[];
  required?: readonly { route: Route; optionsSchema?: string }[];
  peer: Permissions;
}

type Transport =
  | { role: "nsh"; open(hello: Uint8Array): Promise<FrameEndpoint> }
  | { role: "listen" | "dial"; endpoint: FrameEndpoint };

const MAX_PAYLOAD = 8 << 20;
const MAX_OPTIONS = 64 << 10;

export async function openSession(
  transport: Transport,
  services: Services,
): Promise<{ client: Client; close(): Promise<void> }> {
  const { role } = transport;
  const prefix = { listen: "l:", dial: "d:", nsh: "t:" }[role];
  let generation = role === "dial" ? "" : crypto.randomUUID();
  const host = new GatewayHost();
  const local = host.registerOwner("local", services.handlers);
  const context = createContext(services.peer);
  const pending = new Map<string, Reply>();
  const inbound = new Map<string, AbortController>();
  let sequence = 0;
  let closing: Promise<void> | undefined;
  const nextId = () => `${prefix}${++sequence}`;

  function encode(id: string, body: Body) {
    return toBinary(FrameSchema, create(FrameSchema, { version: 1, generation, id, body }));
  }

  const routes = local.manifest.routes.map((route) => {
    if (route.kind !== "unary") invalid("Gateway session only supports unary services");
    return {
      route,
      kind: MethodKind.UNARY,
      timeoutMs: route.timeoutMs,
      maxConcurrency: BigInt(route.maxConcurrency),
      optionsSchema: route.optionsSchema,
    };
  });
  const hello = () => encode("", { case: "hello", value: { routes } });
  const endpoint = transport.role === "nsh" ? await transport.open(hello()) : transport.endpoint;

  function decode(bytes: Uint8Array) {
    const frame = fromBinary(FrameSchema, bytes);
    if (frame.version !== 1 || frame.generation !== generation) invalid("invalid Gateway session");
    return frame;
  }

  const remote = await registerRemote();
  async function registerRemote() {
    try {
      if (role === "listen") endpoint.send(hello());
      const bytes = await endpoint.receive();
      if (!bytes) invalid("missing Gateway manifest");
      const frame = fromBinary(FrameSchema, bytes);
      if (role === "dial") generation = frame.generation;
      if (!generation || frame.version !== 1 || frame.id || frame.generation !== generation) {
        invalid("invalid handshake");
      }
      const expected = role === "dial" ? "hello" : "ready";
      if (frame.body.case !== expected) invalid("unexpected handshake frame");
      const imported = registrations(frame.body.value);
      for (const required of services.required ?? []) {
        const entry = imported.find(({ route }) => route.name === required.route.name);
        if (
          !entry ||
          !accepts(entry.route, required.route).ok ||
          entry.optionsSchema !== required.optionsSchema
        ) {
          throw new GatewayFailure({
            code: "INCOMPATIBLE",
            message: "missing or incompatible method",
          });
        }
      }
      const timeouts = new Map(imported.map((entry) => [entry.route.name, entry.timeoutMs]));
      const owner = host.registerOwner(
        "peer",
        imported,
        [],
        (route, payload, _context, signal, serviceOptions) => {
          if (payload.length > MAX_PAYLOAD || (serviceOptions?.length ?? 0) > MAX_OPTIONS) {
            return Promise.resolve(failure("RESOURCE_EXHAUSTED", "request too large"));
          }
          if (closing) return Promise.resolve(failure("OWNER_UNAVAILABLE", "Gateway closed"));
          if (pending.size >= 256)
            return Promise.resolve(failure("CONCURRENCY_FULL", "Gateway busy"));
          const id = nextId();
          return new Promise<Result<Uint8Array>>((resolve) => {
            const timeout = Math.min(2_147_483_647, (timeouts.get(route.name) ?? 30_000) + 1000);
            const timer = setTimeout(() => {
              pending.get(id)?.(failure("TIMEOUT", "remote handler timed out"));
            }, timeout);
            const abort = () => {
              pending.get(id)?.(failure("CANCELLED", "RPC cancelled"));
              if (role === "nsh") send(nextId(), { case: "invokeCancel", value: id });
            };
            pending.set(id, (result) => {
              pending.delete(id);
              clearTimeout(timer);
              signal?.removeEventListener("abort", abort);
              resolve(result);
            });
            signal?.addEventListener("abort", abort, { once: true });
            send(id, { case: "invoke", value: { route, payload, serviceOptions } });
          });
        },
      );
      if (role === "dial") endpoint.send(encode("", { case: "ready", value: { routes } }));
      return owner;
    } catch (error) {
      local.close();
      await endpoint.close();
      throw error;
    }
  }

  function close() {
    if (closing) return closing;
    closing = endpoint.close();
    for (const finish of pending.values()) finish(failure("OWNER_UNAVAILABLE", "Gateway closed"));
    pending.clear();
    remote.close();
    local.close();
    inbound.clear();
    return closing;
  }

  function disconnect() {
    if (closing) return;
    if (role === "nsh") console.warn("NSH Gateway disconnected");
    void close().catch(() => console.warn("Gateway cleanup failed"));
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
    if (!id) invalid("missing Gateway request ID");
    if (body.case === "result") {
      const finish = pending.get(id);
      if (!finish) return;
      const outcome = body.value.outcome;
      if (outcome.case === "data") {
        if (outcome.value.length > MAX_PAYLOAD) invalid("oversized reply");
        finish(success(outcome.value));
      } else if (outcome.case === "error") {
        finish(failure(outcome.value.code as ErrorCode, outcome.value.message));
      } else invalid("expected unary response");
      return;
    }
    if (role === "nsh" && body.case === "invokeCancel") {
      inbound.get(body.value)?.abort();
      send(id, { case: "result", value: { outcome: { case: "ack", value: {} } } });
      return;
    }
    if (body.case !== "invoke" || !body.value.route || inbound.has(id)) {
      invalid("invalid Gateway invocation");
    }
    const { payload, serviceOptions, contextRef } = body.value;
    if (
      contextRef.length ||
      payload.length > MAX_PAYLOAD ||
      (serviceOptions?.length ?? 0) > MAX_OPTIONS ||
      inbound.size >= 256
    ) {
      const code = contextRef.length ? "UNAUTHORIZED" : "RESOURCE_EXHAUSTED";
      const value = { code, message: "request rejected" };
      send(id, { case: "result", value: { outcome: { case: "error", value } } });
      return;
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
        if (result.ok && result.value.length > MAX_PAYLOAD) {
          result = failure("RESOURCE_EXHAUSTED", "response too large");
        }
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
      if (!bytes)
        throw new GatewayFailure({ code: "OWNER_UNAVAILABLE", message: "Gateway closed" });
      accept(decode(bytes));
    }
  }
  void receive().catch(disconnect);
  return { client: host.client({ caller: role === "nsh" ? "tsx" : "node", trusted: true }), close };
}
