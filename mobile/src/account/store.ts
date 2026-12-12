import { batch, cleanup, effect, lifecycle, platform, signal } from "nsh";
import { AccountSession, type AccountView, type Action, type LinkStatus } from "xiaowei-mobile-nsh";

type Phase = "starting" | "signedOut" | "signedIn" | "unavailable";

export function createAccountStore() {
  const phase = signal<Phase>("starting");
  const email = signal("");
  const server = signal("");
  const error = signal("");
  const busy = signal(false);
  const connection = signal<LinkStatus>("disconnected");

  let session: AccountSession | undefined;
  let active = false;
  let ready = false;
  let pausePending = false;
  let closed = false;
  let transition = Promise.resolve();
  let maintenance: ReturnType<typeof setTimeout> | undefined;
  let revalidate = false;
  let connectedGeneration: number | undefined;
  let rejectedGeneration: number | undefined;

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
      schedule(view.nextMaintenanceAtMs);
    }
  }

  function schedule(at: number) {
    clearTimeout(maintenance);
    const delay = at ? Math.max(1000, Math.min(at - Date.now(), 86_400_000)) : 30_000;
    maintenance = setTimeout(() => void perform("maintain"), delay);
  }

  async function run(action: (current: AccountSession) => Promise<AccountView>) {
    if (!session || !active || !ready || busy()) {
      return;
    }
    clearTimeout(maintenance);
    batch(() => {
      busy.set(true);
      error.set("");
    });
    try {
      const view = await action(session);
      if (!closed) {
        apply(view);
      }
    } catch (failure) {
      if (active && !closed) {
        error.set(failure instanceof Error ? failure.message : "操作未完成，请重试");
        if (email()) {
          schedule(0);
        }
      }
    } finally {
      busy.set(false);
      if (revalidate && ready && active && !closed) {
        revalidate = false;
        void perform("forceRestore");
      }
    }
  }

  function perform(action: Action) {
    if (email()) {
      return run((current) => current.perform(action));
    }
    return Promise.resolve();
  }

  async function observe(current: AccountSession) {
    try {
      while (!closed) {
        const update = await current.nextConnection();
        if (!update || closed) {
          return;
        }
        // pause() clears the target. Its snapshot may arrive after the app becomes active.
        if (pausePending && update.status === "disconnected" && !update.rejected) {
          pausePending = false;
          continue;
        }
        if (!active || !ready) {
          continue;
        }
        pausePending = false;
        const previousStatus = connection();
        connection.set(update.status);

        if (update.rejected && rejectedGeneration !== update.generation) {
          rejectedGeneration = update.generation;
          if (busy()) {
            revalidate = true;
          } else {
            void perform("forceRestore");
          }
        } else if (update.status === "connected") {
          if (connectedGeneration !== undefined && previousStatus !== "connected" && !busy()) {
            void perform("restore");
          }
          connectedGeneration = update.generation;
        }
      }
    } catch {
      if (active && !closed) {
        connection.set("disconnected");
        error.set("暂时无法读取连接状态，请重试");
      }
    }
  }

  function activate() {
    transition = transition.then(async () => {
      if (!active || closed || ready) {
        return;
      }
      try {
        if (!session) {
          session = await AccountSession.open();
          if (closed) {
            await session.close();
            return;
          }
          server.set(session.server());
          void observe(session);
        }
        if (!active) {
          return;
        }
        // Observe connection changes while Rust restores the saved target.
        ready = true;
        const view = await session.activate();
        if (!closed) {
          apply(view);
          if (active && view.email && !view.error) {
            void perform("restore");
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
      session?.cancel();
      pausePending = true;
      connection.set("connecting");
      transition = transition.then(async () => {
        try {
          await session?.pause();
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
    session?.cancel();
    void transition
      .then(() => session?.close())
      .catch(() => {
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
        current.login(address, password, platform.os === "ios" ? "iPhone" : "Android"),
      ),
    retry: () => (ready ? perform("restore") : activate()),
    logout: () => perform("logout"),
  };
}

export type AccountStore = ReturnType<typeof createAccountStore>;
