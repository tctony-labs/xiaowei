import type { BrowserWindow, Rectangle, Screen } from "electron";
import type { LauncherMode } from "../../shared/launcher-model";

export function activateLauncherShortcut(
  window: BrowserWindow | undefined,
  currentMode: LauncherMode,
  target: LauncherMode | "toggle",
  show: () => void,
  opened: (window: BrowserWindow, mode: LauncherMode) => void,
  hide: () => void = () => window?.hide(),
): LauncherMode {
  if (!window || window.isDestroyed()) return currentMode;
  const targetMode = target === "toggle" ? currentMode : target;
  if (currentMode === targetMode && window.isVisible() && window.isFocused()) {
    hide();
    return currentMode;
  }
  if (currentMode !== targetMode) {
    window.setSize(800, targetMode === "search" ? 71 : 580);
  }
  opened(window, targetMode);
  show();
  return targetMode;
}

export function positionLauncher(window: BrowserWindow, workArea: Rectangle): void {
  const [width] = window.getSize();
  // Keep every mode at the same upper-screen anchor, independent of the panel height.
  window.setPosition(
    Math.round(workArea.x + (workArea.width - width) / 2),
    Math.round(workArea.y + workArea.height * 0.15),
  );
}

export type WindowSpaceState = {
  onActiveSpace: boolean;
  canJoinAllSpaces: boolean;
  windowNumber: number;
  collectionBehavior: number;
};

export type LauncherSpaceBridge = {
  readState(window: BrowserWindow): WindowSpaceState;
  setCanJoinAllSpaces(window: BrowserWindow, enabled: boolean): void;
};

export type LauncherSpaceRecoveryResult = {
  status: "active" | "skipped" | "recovered" | "failed";
  state?: WindowSpaceState;
};

export function configureLauncherWorkspaces(
  window: BrowserWindow,
  platform = process.platform,
): void {
  // Ordinary windows own Dock visibility; Electron otherwise calls dock.show() here.
  if (platform === "darwin") {
    window.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
  }
}

export function isLauncherOffActiveSpace(
  window: BrowserWindow | undefined,
  spaces?: LauncherSpaceBridge,
  platform = process.platform,
): boolean {
  if (platform !== "darwin" || !window || window.isDestroyed() || !spaces) return false;
  try {
    return !spaces.readState(window).onActiveSpace;
  } catch (error) {
    console.warn("Failed to inspect Launcher Space state", error);
    return false;
  }
}

export async function ensureLauncherOnActiveSpace(
  window: BrowserWindow | undefined,
  spaces?: LauncherSpaceBridge,
  options?: {
    platform?: NodeJS.Platform;
    clearDelayMs?: number;
    pollIntervalMs?: number;
    settleTimeoutMs?: number;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<LauncherSpaceRecoveryResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin" || !window || window.isDestroyed() || !spaces) {
    return { status: "skipped" };
  }

  const wait = options?.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const clearDelayMs = options?.clearDelayMs ?? 30;
  const pollIntervalMs = options?.pollIntervalMs ?? 25;
  const settleTimeoutMs = options?.settleTimeoutMs ?? 150;

  let state: WindowSpaceState;
  try {
    state = spaces.readState(window);
  } catch (error) {
    console.warn("Failed to inspect Launcher Space state", error);
    return { status: "skipped" };
  }

  if (state.onActiveSpace) return { status: "active", state };

  console.warn("Launcher window is off active Space", {
    windowId: window.id,
    windowNumber: state.windowNumber,
    canJoinAllSpaces: state.canJoinAllSpaces,
    collectionBehavior: state.collectionBehavior,
  });

  try {
    if (state.canJoinAllSpaces) {
      spaces.setCanJoinAllSpaces(window, false);
      await wait(clearDelayMs);
      if (window.isDestroyed()) return { status: "skipped" };
    }

    spaces.setCanJoinAllSpaces(window, true);

    let elapsed = 0;
    while (elapsed < settleTimeoutMs) {
      await wait(pollIntervalMs);
      elapsed += pollIntervalMs;
      if (window.isDestroyed()) return { status: "skipped" };

      state = spaces.readState(window);
      if (state.onActiveSpace) {
        console.info("Recovered Launcher cross-Space membership", {
          windowId: window.id,
          windowNumber: state.windowNumber,
          collectionBehavior: state.collectionBehavior,
          elapsedMs: elapsed,
        });
        return { status: "recovered", state };
      }
    }
  } catch (error) {
    console.warn("Failed to refresh Launcher cross-Space behavior", error);
    return { status: "failed", state };
  }

  console.warn("Launcher window remained off active Space after refresh", {
    windowId: window.id,
    windowNumber: state.windowNumber,
    canJoinAllSpaces: state.canJoinAllSpaces,
    collectionBehavior: state.collectionBehavior,
  });
  return { status: "failed", state };
}

export function showLauncherWindow(
  window: BrowserWindow | undefined,
  screen: Pick<Screen, "getCursorScreenPoint" | "getDisplayNearestPoint" | "getDisplayMatching">,
  platform = process.platform,
  focus: () => void = () => window?.focus(),
): void {
  if (!window || window.isDestroyed()) return;
  const targetDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const bounds = window.getBounds();
  const currentDisplay = screen.getDisplayMatching(bounds);
  if (currentDisplay.id !== targetDisplay.id) {
    const source = currentDisplay.workArea;
    const target = targetDisplay.workArea;
    const defaultX = Math.round(source.x + (source.width - bounds.width) / 2);
    const defaultY = Math.round(source.y + source.height * 0.15);
    if (bounds.x === defaultX && bounds.y === defaultY) {
      positionLauncher(window, target);
    } else {
      // Scale the horizontal center and top edge so panel height does not affect the anchor.
      const horizontalRatio = (bounds.x + bounds.width / 2 - source.x) / source.width;
      const verticalRatio = (bounds.y - source.y) / source.height;
      window.setPosition(
        Math.round(target.x + target.width * horizontalRatio - bounds.width / 2),
        Math.round(target.y + target.height * verticalRatio),
      );
    }
  }

  // Reveal on the active Space before app activation can restore a previous Space.
  if (platform === "darwin") window.showInactive();
  else window.show();
  focus();
}
