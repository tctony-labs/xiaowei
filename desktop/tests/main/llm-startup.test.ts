import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

const require = createRequire(new URL("../../package.json", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "llm-startup-"));
let updaterOpened = false;
let appId = "";
let appName = "";
let singleInstance = true;
const warnings: unknown[][] = [];
let userData: unknown;
const app = Object.assign(new EventEmitter(), {
  setName(name: string) {
    appName = name;
  },
  setAppUserModelId(id: string) {
    appId = id;
  },
  setPath(name: string, path: string) {
    if (name === "userData") userData = path;
  },
  getPath: () => directory,
  getAppPath: () => directory,
  requestSingleInstanceLock: () => singleInstance,
  whenReady: () => Promise.resolve(),
  isPackaged: false,
  getVersion: () => "test",
  quit: () => {
    quit = true;
  },
});
let quit = false;
let failed = false;
let received: unknown;
let receivedAgentRoot: unknown;
let useDefaultShortcuts: unknown;
let modelDefaultPath: unknown;
let modelEnv: unknown;
const inspected: unknown[] = [];
let inspectFailure = false;
let inspectCloseFailure = false;
let gatewaysClosed = 0;
const models = {
  path: join(directory, "models.json"),
  document: { version: 1, providers: [], defaults: {} },
};
let created = false;
const noop = () => {};
const originalConsole = { ...console };
const beforeMonitor = process.listeners("uncaughtExceptionMonitor");
const beforeRejection = process.listeners("unhandledRejection");

mock.module(require.resolve("electron"), {
  exports: {
    app,
    BrowserWindow: { getAllWindows: () => [] },
    clipboard: {},
    globalShortcut: { unregisterAll: noop },
    protocol: { registerSchemesAsPrivileged: noop },
    screen: {},
    shell: {},
  },
});
mock.module(require.resolve("xiaowei-rust"), {
  exports: {
    initializeLogging: noop,
    initializeSearch: async () => {},
    windowSpaceState: () => ({
      onActiveSpace: true,
      canJoinAllSpaces: true,
      windowNumber: 0,
      collectionBehavior: 0,
    }),
    setWindowCanJoinAllSpaces: () => {},
    SparkleUpdater: {
      open() {
        updaterOpened = true;
        return { check() {}, close() {} };
      },
    },
  },
});

mock.module(require.resolve("xiaowei-agent"), { exports: { initializeLogging: noop } });

const replace = (path: string, exports: Record<string, unknown>) =>
  mock.module(new URL(`../../src/main/${path}.ts`, import.meta.url).href, { exports });
replace("app/logging", {
  createLoggers: () => ({
    main: {
      functions: {},
      error: noop,
      warn: (...args: unknown[]) => {
        assert.equal(quit, false, "explain the rejected startup before quitting");
        warnings.push(args);
      },
    },
    renderer: {},
  }),
  createNativeLogSink: () => noop,
  attachRendererLogging: noop,
});
replace("app/menu", { installMenu: noop });
replace("app/tray", { createTray: () => ({ close: noop }) });
replace("windows/system-focus", { createSystemFocus: () => ({ abandon: noop }) });
replace("windows/launcher", {
  createLauncherWindow: () => ({
    show: noop,
    hide: noop,
    opened: noop,
    modeChanged: noop,
    openMode: noop,
    prepareQuit: noop,
    create: async () => {
      created = true;
    },
  }),
});
replace("windows/launcher-shortcuts", { positionLauncher: noop });
replace("windows/settings", { createSettingsWindow: () => ({ open: noop }) });
replace("services/shortcuts/shortcuts", {
  createSettingsShortcuts: () => ({ replace: noop, registerInitial: noop, close: noop }),
  shortcutConfig: noop,
});
replace("services/llm/config", {
  loadConfig: async (env: unknown, path: string) => {
    modelEnv = env;
    modelDefaultPath = path;
    if (failed) throw new Error("configuration failure");
    return models;
  },
});
replace("services/inspect/host", {
  startApplicationInspect: async (options: unknown) => {
    inspected.push(options);
    if (inspectFailure) throw new Error("inspect socket unavailable");
    return {
      async close() {
        if (inspectCloseFailure) throw new Error("inspect shutdown unavailable");
      },
    };
  },
});
replace("app/gateway", {
  createApplicationGateway: async (...args: unknown[]) => {
    receivedAgentRoot = args[3];
    useDefaultShortcuts = (args[5] as { useDefaultShortcuts: boolean }).useDefaultShortcuts;
    received = args[6];
    return {
      settings: { get: async () => ({ shortcuts: {} }) },
      async close() {
        gatewaysClosed++;
      },
    };
  },
});
const { startApplication } = await import("../../src/main/app/bootstrap.ts");

test("bootstrap explains single-instance rejection and validates models before gateway creation", async () => {
  try {
    singleInstance = false;
    startApplication(directory);
    assert.equal(quit, true);
    assert.equal(created, false);
    assert.equal(received, undefined);
    assert.equal(modelDefaultPath, undefined);
    assert.deepEqual(warnings, [
      [
        "Application startup skipped: single-instance lock unavailable; another XiaoWei instance may be running",
        {
          pid: process.pid,
          appPath: directory,
          userData: join(directory, "com.tctony.xiaowei"),
        },
      ],
    ]);
    app.removeAllListeners();
    singleInstance = true;

    const previousRoot = process.env.XIAOWEI_AGENT_HOME;
    const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    Object.defineProperty(process, "resourcesPath", { value: directory, configurable: true });
    process.env.XIAOWEI_AGENT_HOME = join(directory, "module-root");
    try {
      for (const [fail, packaged, tag, failInspect, failInspectClose] of [
        [false, false, undefined, false, false],
        [true, false, undefined, false, false],
        [false, true, "local-update", false, false],
        [false, true, "inspect", false, false],
        [false, true, undefined, false, false],
        [false, false, undefined, true, false],
        [false, false, undefined, false, true],
      ] as const) {
        const localUpdate = tag === "local-update";
        await writeFile(
          join(directory, "package.json"),
          JSON.stringify({ xiaoweiTag: packaged ? tag : "ignored", localUpdate }),
        );
        inspectFailure = failInspect;
        inspectCloseFailure = failInspectClose;
        const beforeClose = gatewaysClosed;
        failed = fail;
        updaterOpened = false;
        app.isPackaged = packaged;
        received = undefined;
        receivedAgentRoot = undefined;
        created = false;
        quit = false;
        startApplication(directory);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(quit, fail, `models=${fail} packaged=${packaged} inspect=${failInspect}`);
        assert.equal(created, !fail);
        assert.equal(received, fail ? undefined : models);
        const shared = join(directory, "com.tctony.xiaowei");
        const root = tag ? join(shared, "isolated", tag) : shared;
        const expectedAgentRoot = tag
          ? join(root, "xiaowei/agent")
          : join(directory, "module-root");
        assert.equal(modelDefaultPath, join(expectedAgentRoot, "models.json"));
        assert.equal(receivedAgentRoot, fail ? undefined : expectedAgentRoot);
        assert.equal(userData, root);
        assert.equal(appId, tag ? `com.tctony.xiaowei.${tag}` : "com.tctony.xiaowei");
        assert.equal(
          appName,
          localUpdate ? "XiaoWei Local Update" : tag ? "XiaoWei Inspect" : "XiaoWei",
        );
        if (!fail) assert.equal(useDefaultShortcuts, !tag);
        if (tag) assert.deepEqual(modelEnv, {});
        assert.equal(
          updaterOpened,
          process.platform === "darwin" && packaged && (!tag || localUpdate),
        );
        app.emit("before-quit", { preventDefault: noop });
        app.emit("will-quit");
        await new Promise(setImmediate);
        assert.equal(gatewaysClosed, beforeClose + (fail ? 0 : 1));
        app.removeAllListeners();
      }
      const connections = inspected as { source: { kind: string }; dataPath: string }[];
      assert.deepEqual(
        connections.map(({ source }) => source.kind),
        ["workspace", "app", "app", "app", "workspace", "workspace"],
      );
      assert.deepEqual(
        connections.map(({ dataPath }) => dataPath),
        [
          join(directory, "com.tctony.xiaowei"),
          join(directory, "com.tctony.xiaowei/isolated/local-update"),
          join(directory, "com.tctony.xiaowei/isolated/inspect"),
          join(directory, "com.tctony.xiaowei"),
          join(directory, "com.tctony.xiaowei"),
          join(directory, "com.tctony.xiaowei"),
        ],
      );
    } finally {
      if (resourcesDescriptor) Object.defineProperty(process, "resourcesPath", resourcesDescriptor);
      else Reflect.deleteProperty(process, "resourcesPath");
      if (previousRoot === undefined) delete process.env.XIAOWEI_AGENT_HOME;
      else process.env.XIAOWEI_AGENT_HOME = previousRoot;
    }
  } finally {
    Object.assign(console, originalConsole);
    for (const listener of process.listeners("uncaughtExceptionMonitor")) {
      if (!beforeMonitor.includes(listener))
        process.removeListener("uncaughtExceptionMonitor", listener);
    }
    for (const listener of process.listeners("unhandledRejection")) {
      if (!beforeRejection.includes(listener))
        process.removeListener("unhandledRejection", listener);
    }
    await rm(directory, { recursive: true, force: true });
  }
});
