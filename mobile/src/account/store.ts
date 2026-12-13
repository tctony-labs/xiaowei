import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { batch, cleanup, effect, lifecycle, platform, signal } from "nsh";
import {
  AccountAction,
  AccountOperationSchema,
  type AccountView,
  type ConnectionSnapshot,
  ConnectionStatus,
  LoginRequestSchema,
} from "proto-mobile-ts";
import { openGateway } from "../gateway";
import type { ConnectionStatus as LinkStatus } from "../ui/account";

type Gateway = Awaited<ReturnType<typeof openGateway>>;

function linkStatus(status: ConnectionStatus): LinkStatus {
  switch (status) {
    case ConnectionStatus.CONNECTING:
      return "connecting";
    case ConnectionStatus.CONNECTED:
      return "connected";
    case ConnectionStatus.RECONNECTING:
      return "reconnecting";
    case ConnectionStatus.DISCONNECTED:
      return "disconnected";
    default:
      throw new Error("Unknown connection status");
  }
}

type Phase = "starting" | "signedOut" | "signedIn" | "unavailable";

export function createAccountStore() {
  const phase = signal<Phase>("starting");
  const email = signal("");
  const server = signal("");
  const error = signal("");
  const busy = signal(false);
  const connection = signal<LinkStatus>("disconnected");

  let gateway: Gateway | undefined;
  let active = false;
  let ready = false;
  let pausePending = false;
  let closed = false;
  let transition = Promise.resolve();
  let maintenance: ReturnType<typeof setTimeout> | undefined;
  let revalidate = false;
  let connectedGeneration: bigint | undefined;
  let rejectedGeneration: bigint | undefined;

  function apply(view: AccountView) {
    batch(() => {
      if (
        active &&
        view.email &&
        !view.error &&
        phase() !== "signedIn" &&
        connection() === "disconnected"
      ) {
        connection.set("connecting");
      }
      server.set(view.server);
      email.set(view.email ?? "");
      error.set(view.error ?? "");
      phase.set(view.email ? "signedIn" : "signedOut");
    });
    if (!view.email) {
      connection.set("disconnected");
      connectedGeneration = undefined;
      rejectedGeneration = undefined;
      return;
    }
    if (active) {
      schedule(Number(view.nextMaintenanceAtMs));
    }
  }

  function schedule(at: number) {
    clearTimeout(maintenance);
    const delay = at ? Math.max(1000, Math.min(at - Date.now(), 86_400_000)) : 30_000;
    maintenance = setTimeout(() => void perform(AccountAction.MAINTAIN), delay);
  }

  async function run(action: (current: Gateway["account"]) => Promise<AccountView>) {
    if (!gateway || !active || !ready || busy()) {
      return;
    }
    clearTimeout(maintenance);
    batch(() => {
      busy.set(true);
      error.set("");
    });
    try {
      const view = await action(gateway.account);
      if (!closed) {
        apply(view);
      }
    } catch {
      if (active && !closed) {
        error.set("操作未完成，请重试");
        if (email()) {
          schedule(0);
        }
      }
    } finally {
      busy.set(false);
      if (revalidate && ready && active && !closed) {
        revalidate = false;
        void perform(AccountAction.FORCE_RESTORE);
      }
    }
  }

  function perform(action: AccountAction) {
    if (email()) {
      return run((current) => current.perform(create(AccountOperationSchema, { action })));
    }
    return Promise.resolve();
  }

  function observe(update: ConnectionSnapshot) {
    if (closed) return;
    const status = linkStatus(update.status);
    // pause() clears the target. Its snapshot may arrive after the app becomes active.
    if (pausePending && status === "disconnected" && !update.rejected) {
      pausePending = false;
      return;
    }
    if (!active || !ready) {
      return;
    }
    pausePending = false;
    const previousStatus = connection();
    connection.set(status);

    if (update.rejected && rejectedGeneration !== update.generation) {
      rejectedGeneration = update.generation;
      if (busy()) {
        revalidate = true;
      } else {
        void perform(AccountAction.FORCE_RESTORE);
      }
    } else if (status === "connected") {
      if (connectedGeneration !== undefined && previousStatus !== "connected" && !busy()) {
        void perform(AccountAction.RESTORE);
      }
      connectedGeneration = update.generation;
    }
  }

  function activate() {
    transition = transition.then(async () => {
      if (!active || closed || ready) {
        return;
      }
      try {
        if (!gateway) {
          const opened = await openGateway(observe);
          if (closed) {
            await opened.close();
            return;
          }
          gateway = opened;
        }
        if (!active) {
          return;
        }
        // Observe connection changes while Rust restores the saved target.
        ready = true;
        const view = await gateway.account.activate(create(EmptySchema));
        if (!closed) {
          apply(view);
          if (active && view.email && !view.error) {
            void perform(AccountAction.RESTORE);
          }
        }
      } catch {
        ready = false;
        if (active && !closed) {
          connection.set("disconnected");
          if (!email()) {
            phase.set("unavailable");
          }
          error.set("无法读取登录信息，请重试");
        }
      }
    });
    return transition;
  }

  effect(() => {
    const state = lifecycle();
    if (state === "active") {
      active = true;
      void activate();
    } else if (state === "background") {
      active = false;
      ready = false;
      revalidate = false;
      connectedGeneration = undefined;
      clearTimeout(maintenance);
      pausePending = true;
      connection.set("connecting");
      transition = transition.then(async () => {
        try {
          await gateway?.account.pause(create(EmptySchema));
        } catch {
          console.warn("Account suspension failed");
        }
      });
    }
  });

  cleanup(() => {
    closed = true;
    active = false;
    clearTimeout(maintenance);
    void gateway?.close().catch(() => {
      console.warn("Account shutdown failed");
    });
  });

  return {
    phase,
    email,
    server,
    error,
    busy,
    connection,
    login: (address: string, password: string) =>
      run((current) =>
        current.login(
          create(LoginRequestSchema, {
            email: address,
            password,
            deviceName: platform.os === "ios" ? "iPhone" : "Android",
          }),
        ),
      ),
    retry: () => (ready ? perform(AccountAction.RESTORE) : activate()),
    logout: () => perform(AccountAction.LOGOUT),
  };
}

export type AccountStore = ReturnType<typeof createAccountStore>;
