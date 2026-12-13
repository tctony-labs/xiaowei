import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { type Frame, FrameSchema, type Manifest, MethodKind } from "proto-gateway-ts";
import type { Client } from "../core/client.js";
import {
  accepts,
  type ErrorCode,
  failure,
  type GatewayError,
  GatewayFailure,
  invalid,
  type Route,
  success,
} from "../core/protocol.js";
import {
  createContext,
  GatewayHost,
  type Permissions,
  type Registration,
} from "../core/registry.js";

import { streamError } from "../core/stream.js";
import {
  type Body,
  checkedPolicy,
  decodePolicy,
  localStreams,
  type Outcome,
  openRemote,
} from "./streams.js";

export interface FrameEndpoint {
  send(bytes: Uint8Array): void;
  receive(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

type Reply = (result: Outcome | GatewayError) => void;

function registrations(manifest: Manifest, streams: boolean): Registration[] {
  if (manifest.events.length) invalid("unsupported event registration");
  return manifest.routes.map((entry) => {
    const stream = entry.kind === MethodKind.SERVER_STREAMING;
    if (
      !entry.route ||
      (stream
        ? !streams || !entry.streamPolicy || entry.optionsSchema !== undefined
        : entry.kind !== MethodKind.UNARY || entry.streamPolicy)
    ) {
      invalid("invalid Gateway registration");
    }
    return {
      route: { ...entry.route, kind: stream ? "serverStreaming" : "unary" },
      timeoutMs: entry.timeoutMs,
      maxConcurrency: Number(entry.maxConcurrency),
      optionsSchema: entry.optionsSchema,
      streamPolicy: entry.streamPolicy && decodePolicy(entry.streamPolicy),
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
  for (const entry of services.handlers) {
    if (entry.route.kind === "serverStreaming" && !entry.streamHandler) {
      invalid("missing stream handler");
    }
  }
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

  const streams = role !== "nsh";
  const producers = localStreams(host, local, context, send);
  const routes = local.manifest.routes.map((route) => {
    const stream = route.kind === "serverStreaming";
    if (stream && (!streams || route.optionsSchema !== undefined)) invalid("invalid stream export");
    return {
      route,
      kind: stream ? MethodKind.SERVER_STREAMING : MethodKind.UNARY,
      streamPolicy: stream ? checkedPolicy(route.streamPolicy) : undefined,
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
      const imported = registrations(frame.body.value, streams);
      for (const required of services.required ?? []) {
        const entry = imported.find(({ route }) => route.name === required.route.name);
        if (
          !entry ||
          entry.route.kind !== required.route.kind ||
          !accepts({ ...entry.route, kind: "unary" }, { ...required.route, kind: "unary" }).ok ||
          entry.optionsSchema !== required.optionsSchema
        ) {
          throw new GatewayFailure({
            code: "INCOMPATIBLE",
            message: "missing or incompatible method",
          });
        }
      }
      const methods = new Map(imported.map((entry) => [entry.route.name, entry]));
      const owner = host.registerOwner(
        "peer",
        imported,
        [],
        async (route, payload, _context, signal, serviceOptions) => {
          if (payload.length > MAX_PAYLOAD || (serviceOptions?.length ?? 0) > MAX_OPTIONS) {
            return failure("RESOURCE_EXHAUSTED", "request too large");
          }
          const timeout = methods.get(route.name)?.timeoutMs ?? 30_000;
          const body = { case: "invoke" as const, value: { route, payload, serviceOptions } };
          const outcome = await request(nextId(), body, timeout, signal);
          if (outcome.case !== "data") invalid("expected unary response");
          return success(outcome.value);
        },
        (route, payload, _context, options) => {
          const method = methods.get(route.name);
          if (!method?.streamPolicy) throw streamError("WRONG_METHOD_KIND", "expected stream");
          return openRemote(
            { nextId, send, request },
            route,
            payload,
            checkedPolicy(method.streamPolicy),
            options,
          );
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

  async function request(id: string, body: Body, timeoutMs: number, signal?: AbortSignal) {
    if (closing) throw streamError("OWNER_UNAVAILABLE", "Gateway closed");
    if (pending.size >= 256) throw streamError("CONCURRENCY_FULL", "Gateway busy");
    if (signal?.aborted) throw streamError("CANCELLED", "RPC cancelled");
    return new Promise<Outcome>((resolve, reject) => {
      const cancel = (code: ErrorCode) => {
        pending.get(id)?.({ code, message: "RPC interrupted" });
        if (body?.case === "invoke") send(nextId(), { case: "invokeCancel", value: id });
      };
      const timer = setTimeout(() => cancel("TIMEOUT"), Math.min(2_147_483_647, timeoutMs + 1000));
      const abort = () => cancel("CANCELLED");
      pending.set(id, (result) => {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if ("code" in result) reject(new GatewayFailure(result));
        else if (result.case === "error") {
          reject(streamError(result.value.code as ErrorCode, result.value.message));
        } else resolve(result);
      });
      signal?.addEventListener("abort", abort, { once: true });
      send(id, body);
    });
  }

  function close() {
    if (closing) return closing;
    closing = endpoint.close();
    for (const finish of pending.values())
      finish({ code: "OWNER_UNAVAILABLE", message: "Gateway closed" });
    pending.clear();
    remote.close();
    local.close();
    producers.close();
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
      if (outcome.case === "data" && outcome.value.length > MAX_PAYLOAD) invalid("oversized reply");
      finish(outcome);
      return;
    }
    if (inbound.has(id) || producers.has(id)) invalid("duplicate request");
    if (streams && body.case === "streamOpen") {
      void producers.open(id, body.value).catch(disconnect);
      return;
    }
    if (streams && body.case === "streamNext") {
      void producers.next(id, body.value).catch(disconnect);
      return;
    }
    if (streams && body.case === "streamCancel") {
      producers.cancel(body.value);
      send(id, { case: "result", value: { outcome: { case: "ack", value: {} } } });
      return;
    }
    if (body.case === "invokeCancel") {
      inbound.get(body.value)?.abort();
      send(id, { case: "result", value: { outcome: { case: "ack", value: {} } } });
      return;
    }
    if (body.case !== "invoke" || !body.value.route) {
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
