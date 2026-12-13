import type { Registration } from "../core/registry.js";
import { type FrameEndpoint, openSession } from "../framed/index.js";

export {
  bindClient,
  bindHandlers,
  bindStreamClient,
  bindStreamHandlers,
  type ServiceClient,
} from "../binding/index.js";

export type NshEndpoint = FrameEndpoint;

/** Each app-owned NSH surface has one trusted Rust peer. */
export function connectNsh(
  open: (hello: Uint8Array) => Promise<NshEndpoint>,
  handlers: readonly Registration[] = [],
) {
  return openSession(
    { role: "nsh", open },
    {
      handlers,
      peer: { caller: "rust", trusted: true },
    },
  );
}
