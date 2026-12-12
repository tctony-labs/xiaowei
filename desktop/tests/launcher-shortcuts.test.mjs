import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activateLauncherShortcut,
  configureLauncherWorkspaces,
  ensureLauncherOnActiveSpace,
  isLauncherOffActiveSpace,
  positionLauncher,
  showLauncherWindow,
} from "../src/main/windows/launcher-shortcuts.ts";

function fixture({ visible = true, focused = true, destroyed = false } = {}) {
  const calls = [];
  return {
    calls,
    show: () => calls.push(["show"]),
    opened: (_window, mode) => calls.push(["opened", mode]),
    window: {
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      isFocused: () => focused,
      hide: () => calls.push(["hide"]),
      setSize: (...size) => calls.push(["size", ...size]),
      webContents: { send: (...args) => calls.push(["send", ...args]) },
    },
  };
}

test("same-mode shortcuts hide only when the launcher is visible and focused", () => {
  for (const mode of ["search", "clipboard", "quick-chat"]) {
    const { window, show, calls, opened } = fixture();
    assert.equal(activateLauncherShortcut(window, mode, mode, show, opened), mode);
    assert.deepEqual(calls, [["hide"]]);
    for (const state of [{ visible: false }, { focused: false }]) {
      const next = fixture(state);
      activateLauncherShortcut(next.window, mode, mode, next.show, next.opened);
      assert.deepEqual(next.calls, [["opened", mode], ["show"]]);
    }
  }
});

test("cross-mode shortcuts resize and switch before showing instead of hiding", () => {
  for (const [from, to, height] of [
    ["search", "clipboard", 580],
    ["clipboard", "search", 71],
    ["search", "quick-chat", 580],
    ["clipboard", "quick-chat", 580],
    ["quick-chat", "clipboard", 580],
  ]) {
    const { window, show, calls, opened } = fixture();
    assert.equal(activateLauncherShortcut(window, from, to, show, opened), to);
    assert.deepEqual(calls, [["size", 800, height], ["opened", to], ["show"]]);
  }
});

test("missing or destroyed windows are ignored", () => {
  const { window, show, calls, opened } = fixture({ destroyed: true });
  assert.equal(activateLauncherShortcut(undefined, "search", "clipboard", show, opened), "search");
  assert.equal(activateLauncherShortcut(window, "search", "clipboard", show, opened), "search");
  assert.deepEqual(calls, []);
});

test("search, expanded results and clipboard share the same top-left on each display", () => {
  for (const workArea of [
    { x: 0, y: 25, width: 1440, height: 875 },
    { x: -1920, y: -1080, width: 1920, height: 1055 },
  ]) {
    const positions = [];
    for (const height of [71, 536, 580]) {
      positionLauncher(
        {
          getSize: () => [800, height],
          setPosition: (x, y) => positions.push([x, y]),
        },
        workArea,
      );
    }
    assert.deepEqual(positions[1], positions[0]);
    assert.deepEqual(positions[2], positions[0]);
    assert.equal(positions[0][0], workArea.x + (workArea.width - 800) / 2);
    assert.ok(positions[0][1] >= workArea.y);
  }
});

test("dragging then hiding and invoking a shortcut preserves position until explicit reset", () => {
  let position = [0, 0];
  let visible = false;
  let focused = false;
  const window = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isFocused: () => focused,
    getSize: () => [800, 71],
    setPosition: (x, y) => {
      position = [x, y];
    },
    setSize: () => {},
    show: () => {
      visible = true;
    },
    showInactive: () => {
      visible = true;
    },
    focus: () => {
      focused = true;
    },
    hide: () => {
      visible = false;
      focused = false;
    },
    webContents: { send: () => {} },
  };
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const screen = {
    getCursorScreenPoint: () => ({ x: 200, y: 200 }),
    getDisplayNearestPoint: () => ({ id: 1, workArea }),
    getDisplayMatching: () => ({ id: 1 }),
  };
  window.getBounds = () => ({ x: position[0], y: position[1], width: 800, height: 71 });
  positionLauncher(window, workArea);
  const initial = [...position];
  showLauncherWindow(window, screen);
  window.setPosition(120, 300);
  window.hide();
  activateLauncherShortcut(
    window,
    "search",
    "search",
    () => showLauncherWindow(window, screen),
    () => {},
  );
  assert.deepEqual(position, [120, 300]);
  assert.equal(visible, true);
  assert.equal(focused, true);
  activateLauncherShortcut(
    window,
    "search",
    "clipboard",
    () => showLauncherWindow(window, screen),
    () => {},
  );
  assert.deepEqual(position, [120, 300]);
  positionLauncher(window, workArea);
  assert.deepEqual(position, initial);
});

test("invoking the launcher follows the cursor to another display before showing", () => {
  for (const [x, y, expected] of [
    [320, 156, [-1360, -922]],
    [120, 300, [-1627, -748]],
  ]) {
    for (const height of [71, 536, 580]) {
      const calls = [];
      const cursor = { x: -1000, y: -500 };
      const workArea = { x: -1920, y: -1080, width: 1920, height: 1055 };
      const bounds = { x, y, width: 800, height };
      const window = {
        isDestroyed: () => false,
        getBounds: () => bounds,
        getSize: () => [800, height],
        setPosition: (...position) => calls.push(["position", ...position]),
        show: () => calls.push(["show"]),
        showInactive: () => calls.push(["show"]),
        focus: () => calls.push(["focus"]),
      };
      const screen = {
        getCursorScreenPoint: () => cursor,
        getDisplayNearestPoint: (point) => {
          assert.deepEqual(point, cursor);
          return { id: 2, workArea };
        },
        getDisplayMatching: (rectangle) => {
          assert.deepEqual(rectangle, bounds);
          return { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
        },
      };

      showLauncherWindow(window, screen);

      assert.deepEqual(calls, [["position", ...expected], ["show"], ["focus"]]);
    }
  }
});

test("macOS configures all-Space visibility once and reveals with showInactive before focus", () => {
  const calls = [];
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const window = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 320, y: 156, width: 800, height: 71 }),
    setVisibleOnAllWorkspaces: (visible, options) =>
      calls.push(["all-workspaces", visible, options]),
    showInactive: () => calls.push(["show-inactive"]),
    focus: () => calls.push(["focus"]),
  };
  const screen = {
    getCursorScreenPoint: () => ({ x: 200, y: 200 }),
    getDisplayNearestPoint: () => ({ id: 1, workArea }),
    getDisplayMatching: () => ({ id: 1, workArea }),
  };

  configureLauncherWorkspaces(window, "darwin");
  for (let invocation = 0; invocation < 2; invocation++) {
    showLauncherWindow(window, screen, "darwin");
  }

  assert.deepEqual(calls, [
    ["all-workspaces", true, { skipTransformProcessType: true }],
    ["show-inactive"],
    ["focus"],
    ["show-inactive"],
    ["focus"],
  ]);
});

test("ensureLauncherOnActiveSpace skips toggles when already on the active Space", async () => {
  const calls = [];
  const window = { id: 1, isDestroyed: () => false };
  const result = await ensureLauncherOnActiveSpace(
    window,
    {
      readState: () => ({
        onActiveSpace: true,
        canJoinAllSpaces: true,
        windowNumber: 125813,
        collectionBehavior: 0x101,
      }),
      setCanJoinAllSpaces: (_w, enabled) => calls.push(["set", enabled]),
    },
    {
      platform: "darwin",
      wait: async (ms) => {
        calls.push(["wait", ms]);
      },
    },
  );

  assert.equal(result.status, "active");
  assert.deepEqual(calls, []);
});

test("ensureLauncherOnActiveSpace clears, waits, reapplies, and confirms active Space", async () => {
  const calls = [];
  let pollCount = 0;
  let onActive = false;
  const window = { id: 1, isDestroyed: () => false };
  const result = await ensureLauncherOnActiveSpace(
    window,
    {
      readState: () => ({
        onActiveSpace: onActive,
        canJoinAllSpaces: true,
        windowNumber: 125813,
        collectionBehavior: 0x101,
      }),
      setCanJoinAllSpaces: (_w, enabled) => {
        calls.push(["set", enabled]);
      },
    },
    {
      platform: "darwin",
      clearDelayMs: 30,
      pollIntervalMs: 25,
      settleTimeoutMs: 100,
      wait: async (ms) => {
        calls.push(["wait", ms]);
        if (ms === 25) {
          pollCount++;
          if (pollCount === 2) onActive = true;
        }
      },
    },
  );

  assert.equal(result.status, "recovered");
  assert.deepEqual(calls, [
    ["set", false],
    ["wait", 30],
    ["set", true],
    ["wait", 25],
    ["wait", 25],
  ]);
});

test("ensureLauncherOnActiveSpace reports failure when window remains off active Space", async () => {
  const calls = [];
  const window = { id: 1, isDestroyed: () => false };
  const result = await ensureLauncherOnActiveSpace(
    window,
    {
      readState: () => ({
        onActiveSpace: false,
        canJoinAllSpaces: true,
        windowNumber: 125813,
        collectionBehavior: 0x101,
      }),
      setCanJoinAllSpaces: (_w, enabled) => calls.push(["set", enabled]),
    },
    {
      platform: "darwin",
      clearDelayMs: 30,
      pollIntervalMs: 25,
      settleTimeoutMs: 50,
      wait: async (ms) => {
        calls.push(["wait", ms]);
      },
    },
  );

  assert.equal(result.status, "failed");
  assert.equal(result.state?.windowNumber, 125813);
  assert.deepEqual(calls, [
    ["set", false],
    ["wait", 30],
    ["set", true],
    ["wait", 25],
    ["wait", 25],
  ]);
});

test("ensureLauncherOnActiveSpace and isLauncherOffActiveSpace handle errors and non-macOS safely", async () => {
  const active = { id: 1, isDestroyed: () => false };
  const destroyed = { id: 2, isDestroyed: () => true };
  const failingBridge = {
    readState: () => {
      throw new Error("window content view missing");
    },
    setCanJoinAllSpaces: () => {},
  };

  assert.equal(
    (await ensureLauncherOnActiveSpace(active, failingBridge, { platform: "linux" })).status,
    "skipped",
  );
  assert.equal(
    (await ensureLauncherOnActiveSpace(destroyed, failingBridge, { platform: "darwin" })).status,
    "skipped",
  );
  assert.equal(
    (await ensureLauncherOnActiveSpace(active, failingBridge, { platform: "darwin" })).status,
    "skipped",
  );
  assert.equal(isLauncherOffActiveSpace(active, failingBridge, "darwin"), false);
  assert.equal(
    isLauncherOffActiveSpace(
      active,
      {
        readState: () => ({
          onActiveSpace: false,
          canJoinAllSpaces: true,
          windowNumber: 1,
          collectionBehavior: 0x101,
        }),
        setCanJoinAllSpaces: () => {},
      },
      "darwin",
    ),
    true,
  );
});

test("other platforms do not configure macOS workspaces", () => {
  configureLauncherWorkspaces({}, "linux");
  configureLauncherWorkspaces({}, "win32");
});

test("other platforms show and focus the launcher normally", () => {
  const calls = [];
  const display = { id: 1 };
  const window = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 71 }),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
  const screen = {
    getCursorScreenPoint: () => ({ x: 200, y: 200 }),
    getDisplayNearestPoint: () => display,
    getDisplayMatching: () => display,
  };

  for (const platform of ["linux", "win32"]) {
    showLauncherWindow(window, screen, platform);
  }

  assert.deepEqual(calls, ["show", "focus", "show", "focus"]);
});

test("macOS recovers a hidden launcher registered on a previous Space before activation", async () => {
  let activeSpace = 1;
  let windowSpace = 3;
  let visible = false;
  let focused = false;
  let canJoinAllSpaces = true;
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const window = {
    id: 1,
    isDestroyed: () => false,
    getBounds: () => ({ x: 320, y: 156, width: 800, height: 71 }),
    show() {
      // App activation can restore its previous Space while every window is hidden.
      activeSpace = windowSpace;
      visible = true;
    },
    showInactive() {
      visible = true;
    },
    focus() {
      activeSpace = windowSpace;
      focused = true;
    },
  };
  const screen = {
    getCursorScreenPoint: () => ({ x: 200, y: 200 }),
    getDisplayNearestPoint: () => ({ id: 1, workArea }),
    getDisplayMatching: () => ({ id: 1, workArea }),
  };

  for (const space of [1, 2, 1]) {
    activeSpace = space;
    visible = false;
    focused = false;

    const recovery = await ensureLauncherOnActiveSpace(
      window,
      {
        readState: () => ({
          onActiveSpace: windowSpace === activeSpace,
          canJoinAllSpaces,
          windowNumber: 125813,
          collectionBehavior: canJoinAllSpaces ? 0x101 : 0x100,
        }),
        setCanJoinAllSpaces: (_w, enabled) => {
          assert.equal(visible, false);
          canJoinAllSpaces = enabled;
          if (enabled) windowSpace = activeSpace;
        },
      },
      {
        platform: "darwin",
        wait: async () => {},
      },
    );
    assert.equal(recovery.status, "recovered");

    showLauncherWindow(window, screen, "darwin");

    assert.equal(activeSpace, space);
    assert.equal(visible, true);
    assert.equal(focused, true);
  }
});

test("main shortcut toggles every mode without changing its presentation", () => {
  for (const mode of ["search", "clipboard", "quick-chat"]) {
    for (const state of [{ visible: false }, { focused: false }]) {
      const next = fixture(state);
      assert.equal(
        activateLauncherShortcut(next.window, mode, "toggle", next.show, next.opened),
        mode,
      );
      assert.deepEqual(next.calls, [["opened", mode], ["show"]]);
    }
    const visible = fixture();
    assert.equal(
      activateLauncherShortcut(visible.window, mode, "toggle", visible.show, visible.opened),
      mode,
    );
    assert.deepEqual(visible.calls, [["hide"]]);
  }
});
