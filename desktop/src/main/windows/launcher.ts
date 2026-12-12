import { join } from "node:path";
import { app, BrowserWindow, screen } from "electron";
import type { LauncherMode } from "../../shared/launcher-model";
import type { createFocusSession } from "./focus-session";
import {
  activateLauncherShortcut,
  configureLauncherWorkspaces,
  ensureLauncherOnActiveSpace,
  isLauncherOffActiveSpace,
  type LauncherSpaceBridge,
  positionLauncher,
  showLauncherWindow,
} from "./launcher-shortcuts";
import { restrictNavigation } from "./navigation";

export function createLauncherWindow(options: {
  moduleDir: string;
  register(window: BrowserWindow): void;
  opened(window: BrowserWindow, mode: LauncherMode): void;
  pinChanged?(window: BrowserWindow, pinned: boolean): void;
  focus?: ReturnType<typeof createFocusSession>;
  spaces?: LauncherSpaceBridge;
}) {
  let launcher: BrowserWindow | undefined;
  let launcherMode: LauncherMode = "search";
  let launcherPinned = false;
  let quitting = false;
  let restoring = false;
  let pendingShow: Promise<void> | undefined;
  let ready = false;
  let requestedShow = false;
  let requestedMode: LauncherMode | "toggle" | undefined;
  let generation = 0;

  function focusLauncher(): void {
    if (!launcher || launcher.isDestroyed()) return;
    if (process.platform === "darwin" && launcherMode === "quick-chat") {
      // A key panel can still need app activation to receive keyboard input on macOS.
      app.focus({ steal: true });
    }
    launcher.focus();
  }

  function modeChanged(mode: LauncherMode): void {
    if (launcherMode === mode) return;
    launcherMode = mode;
    if (mode === "quick-chat" && launcher && !launcher.isDestroyed() && launcher.isVisible()) {
      if (isLauncherOffActiveSpace(launcher, options.spaces)) {
        showLauncher();
      } else {
        focusLauncher();
      }
    }
  }

  function setPinned(pinned: boolean): boolean {
    if (!launcher || launcher.isDestroyed() || quitting)
      throw new Error("Launcher is not available");
    if (pinned !== launcherPinned) {
      launcherPinned = pinned;
      console.debug("Launcher pin changed", { mode: launcherMode, pinned });
      options.pinChanged?.(launcher, pinned);
    }
    return launcherPinned;
  }

  async function dismiss(restore: boolean): Promise<boolean> {
    if (!launcher || launcher.isDestroyed()) return false;
    generation++;
    restoring = true;
    launcher.hide();
    try {
      if (restore) return (await options.focus?.restore()) ?? true;
      options.focus?.abandon();
      return true;
    } finally {
      restoring = false;
    }
  }

  function openLauncherMode(mode: LauncherMode | "toggle"): void {
    if (!ready) {
      requestedMode = mode;
      return;
    }
    activateLauncherShortcut(
      launcher,
      launcherMode,
      mode,
      showLauncher,
      (window, openedMode) => {
        modeChanged(openedMode);
        options.opened(window, openedMode);
      },
      () => {
        void dismiss(true).catch((error) => console.error("Focus restore failed", error));
      },
    );
  }

  function showLauncher(): void {
    if (!ready) {
      requestedShow = true;
      return;
    }
    if (quitting || pendingShow || !launcher || launcher.isDestroyed()) return;
    if (launcher.isVisible()) {
      if (launcher.isFocused()) return;
      if (!isLauncherOffActiveSpace(launcher, options.spaces)) {
        focusLauncher();
        return;
      }
      launcher.hide();
    }
    const showGeneration = ++generation;
    pendingShow = (async () => {
      if (options.focus && !(await options.focus.begin())) return;
      if (quitting || showGeneration !== generation) return;

      const recovery = await ensureLauncherOnActiveSpace(launcher, options.spaces);
      if (quitting || showGeneration !== generation) return;

      if (recovery.status === "failed") {
        console.warn("Recreating Launcher window after Space recovery failure", {
          windowId: launcher?.id,
          windowNumber: recovery.state?.windowNumber,
        });
        await recreateWindow();
        if (quitting || showGeneration !== generation || !launcher || launcher.isDestroyed()) {
          return;
        }
        options.opened(launcher, launcherMode);
        if (launcherPinned) options.pinChanged?.(launcher, launcherPinned);
      }

      if (!quitting && showGeneration === generation) {
        showLauncherWindow(launcher, screen, process.platform, focusLauncher);
      }
    })()
      .catch((error: unknown) => {
        options.focus?.abandon();
        console.error("Launcher presentation failed", error);
      })
      .finally(() => {
        pendingShow = undefined;
      });
  }

  function resetLauncherPosition(): void {
    if (!launcher || launcher.isDestroyed()) return;
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    positionLauncher(launcher, workArea);
  }

  async function createWindow(recreate = false): Promise<void> {
    const previous = recreate ? launcher : undefined;
    const height = launcherMode === "search" ? 71 : 580;
    const window = new BrowserWindow({
      width: 800,
      height,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      // Search and clipboard must not activate background settings windows.
      type: process.platform === "darwin" ? "panel" : undefined,
      show: false,
      transparent: true,
      hasShadow: false,
      title: "XiaoWei",
      backgroundColor: "#00000000",
      webPreferences: {
        preload: join(options.moduleDir, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    configureLauncherWorkspaces(window);
    ready = false;
    launcher = window;
    options.register(window);
    if (previous && !previous.isDestroyed()) previous.destroy();

    const readyToShow = new Promise<void>((resolve) => {
      window.once("ready-to-show", () => {
        if (window !== launcher) {
          resolve();
          return;
        }
        ready = true;
        resetLauncherPosition();
        if (!recreate) {
          if (requestedMode !== undefined) openLauncherMode(requestedMode);
          else if (requestedShow || process.platform !== "darwin") showLauncher();
          requestedMode = undefined;
          requestedShow = false;
        }
        resolve();
      });
    });

    window.on("blur", () => {
      if (window !== launcher || restoring || window.webContents.isDevToolsOpened()) return;

      // macOS main-window changes can emit blur while a floating window stays key.
      const focused = window.isFocused();
      const retained = focused || launcherPinned;

      console.debug("Launcher window blurred", {
        mode: launcherMode,
        focused,
        pinned: launcherPinned,
        retained,
      });

      if (!retained) void dismiss(false);
    });
    window.on("close", (event) => {
      if (window !== launcher) return;
      if (!quitting) {
        event.preventDefault();
        void dismiss(true).catch((error) => console.error("Focus restore failed", error));
      }
    });
    restrictNavigation(window.webContents, !app.isPackaged);
    try {
      if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
        await window.loadURL(process.env.ELECTRON_RENDERER_URL);
      } else {
        await window.loadFile(join(options.moduleDir, "../renderer/index.html"));
      }
      if (recreate && !window.isDestroyed()) await readyToShow;
    } catch (error) {
      // Reloading or closing the window can cancel an in-progress navigation.
      if (error instanceof Error && "code" in error && error.code === "ERR_ABORTED") return;
      throw error;
    }
  }

  function recreateWindow(): Promise<void> {
    return createWindow(true);
  }

  return {
    create: createWindow,
    show: showLauncher,
    openMode: openLauncherMode,
    async showMode(mode: LauncherMode = launcherMode): Promise<void> {
      if (!ready || quitting || !launcher || launcher.isDestroyed()) {
        throw new Error("Launcher is not ready");
      }
      if (mode !== launcherMode || !launcher?.isVisible()) openLauncherMode(mode);
      else showLauncher();
      const current = generation;
      await pendingShow;

      // Native show/focus can settle after Electron returns from the presentation calls.
      const deadline = Date.now() + 1000;
      while (
        !quitting &&
        !launcher.isDestroyed() &&
        current === generation &&
        launcherMode === mode
      ) {
        if (launcher.isVisible() && launcher.isFocused()) return;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      console.warn("Launcher presentation did not settle", {
        requestedMode: mode,
        mode: launcherMode,
        expectedGeneration: current,
        generation,
        visible: !launcher.isDestroyed() && launcher.isVisible(),
        focused: !launcher.isDestroyed() && launcher.isFocused(),
        quitting,
      });
      throw new Error("Launcher did not become visible and focused in the requested mode");
    },
    async hideAndRestore(): Promise<boolean | null> {
      if (!launcher || launcher.isDestroyed() || !launcher.isVisible()) return null;
      return dismiss(true);
    },
    snapshot: () => ({
      mode: launcherMode,
      pinned: launcherPinned,
      ready,
      showPending: Boolean(pendingShow),
      generation,
      focus: options.focus?.snapshot() ?? null,
    }),
    hideTransient() {
      if (!launcherPinned) void dismiss(false);
    },
    pinState(window: BrowserWindow, pinned?: boolean): boolean {
      if (window !== launcher || window.isDestroyed()) throw new Error("Not a launcher window");
      return pinned === undefined ? launcherPinned : setPinned(pinned);
    },
    setPinned,
    owns: (window: object) => window === launcher,
    generation: () => generation,
    dismiss,
    modeChanged,
    prepareQuit() {
      quitting = true;
      options.focus?.abandon();
    },
  };
}
