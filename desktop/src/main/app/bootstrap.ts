import { mkdirSync, readFileSync } from "node:fs";
import { open, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { app, BrowserWindow, clipboard, globalShortcut, protocol, screen, shell } from "electron";
import { initializeLogging as initializeAgentLogging } from "xiaowei-agent";

import {
  initializeLogging,
  initializeSearch,
  SparkleUpdater,
  setWindowCanJoinAllSpaces,
  windowSpaceState,
} from "xiaowei-rust";
import { appIdentity } from "../../../app-identity";
import { startApplicationInspect } from "../services/inspect/host";
import { loadConfig } from "../services/llm/config";
import { createShortcutRegistry } from "../services/shortcuts/registry";
import { createSettingsShortcuts, shortcutConfig } from "../services/shortcuts/shortcuts";
import { createUpdateService } from "../services/update/service";
import { createLauncherWindow } from "../windows/launcher";
import { positionLauncher } from "../windows/launcher-shortcuts";
import { createOrdinaryWindows } from "../windows/ordinary-windows";
import { createSettingsWindow } from "../windows/settings";
import { windowSnapshots } from "../windows/snapshots";
import { createSystemFocus } from "../windows/system-focus";
import { createApplicationGateway } from "./gateway";
import { attachRendererLogging, createLoggers, createNativeLogSink } from "./logging";
import { installMenu } from "./menu";
import { createPaths } from "./paths";
import { createTray } from "./tray";

export function startApplication(moduleDir: string): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: "xiaowei-icon", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);

  let gateway: Awaited<ReturnType<typeof createApplicationGateway>> | undefined;
  let tray: ReturnType<typeof createTray> | undefined;
  let inspect: Awaited<ReturnType<typeof startApplicationInspect>> | undefined;
  let shutdownComplete = false;
  let shutdown: Promise<void> | undefined;

  const metadata = app.isPackaged
    ? JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"))
    : {};
  const identity = appIdentity(metadata.xiaoweiTag);
  const updates = createUpdateService({
    enabled: app.isPackaged && (!identity.tag || metadata.localUpdate === true),
    platform: process.platform,
    frameworkPath: app.isPackaged
      ? join(process.resourcesPath, "../Frameworks/Sparkle.framework")
      : "",
    open: (path, event) => SparkleUpdater.open(path, event),
    windowVisibilityChanged: (visible) => ordinaryWindows.setNativeWindowVisible(visible),
    async prepareInstall() {
      console.info("Preparing application for Sparkle installation");
      await closeApplication();
    },
  });

  function closeApplication(): Promise<void> {
    shutdown ??= (async () => {
      launcher.prepareQuit();
      await inspect
        ?.close()
        .catch((error: unknown) => console.error("Inspect shutdown failed", error));
      ordinaryWindows.close();
      tray?.close();
      await gateway?.close();
      shutdownComplete = true;
    })();
    return shutdown;
  }
  const resourceDirectory = app.isPackaged
    ? join(process.resourcesPath, "logo-sizes")
    : join(app.getAppPath(), "resources/logo-sizes");
  const ordinaryWindows = createOrdinaryWindows(
    process.platform === "darwin" ? app.dock : undefined,
    () => {
      // Showing the Dock can restore the development host's Electron icon.
      if (!app.isPackaged) app.dock?.setIcon(join(resourceDirectory, "icon-512.png"));
    },
  );
  const launcher = createLauncherWindow({
    moduleDir,
    focus: process.platform === "darwin" ? createSystemFocus() : undefined,
    spaces:
      process.platform === "darwin"
        ? {
            readState: (window) => windowSpaceState(window.getNativeWindowHandle()),
            setCanJoinAllSpaces: (window, enabled) =>
              setWindowCanJoinAllSpaces(window.getNativeWindowHandle(), enabled),
          }
        : undefined,
    register: (window) => gateway?.register(window),
    opened: (window, mode) => gateway?.opened(window, mode),
    pinChanged: (window, pinned) => gateway?.pinChanged(window, pinned),
  });
  const settingsWindow = createSettingsWindow({
    moduleDir,
    hideTransientLauncher: launcher.hideTransient,
    register(window) {
      ordinaryWindows.register(window);
      gateway?.register(window);
    },
  });
  const shortcutRegistry = createShortcutRegistry(globalShortcut);
  const shortcuts = createSettingsShortcuts(shortcutRegistry, process.platform, {
    main: () => launcher.openMode("toggle"),
    quickChat: () => launcher.openMode("quick-chat"),
    clipboard: () => launcher.openMode("clipboard"),
  });

  app.setName(identity.productName);
  app.setAppUserModelId(identity.appId);
  const paths = createPaths(app.getPath("appData"), process.env, identity);
  mkdirSync(paths.electronRootDir, { recursive: true });
  app.setPath("userData", paths.electronRootDir);

  const logs = createLoggers(paths.logs, !app.isPackaged);
  if (!app.requestSingleInstanceLock()) {
    logs.main.warn(
      "Application startup skipped: single-instance lock unavailable; another XiaoWei instance may be running",
      { pid: process.pid, appPath: app.getAppPath(), userData: paths.electronRootDir },
    );
    app.quit();
  } else {
    if (process.platform === "darwin") {
      ordinaryWindows.initialize();
    }

    Object.assign(console, logs.main.functions);
    process.on("uncaughtExceptionMonitor", (error, origin) => logs.main.error(origin, error));
    process.on("unhandledRejection", (error) => logs.main.error("Unhandled rejection", error));
    const nativeLog = createNativeLogSink(logs.main);
    initializeLogging(!app.isPackaged, nativeLog);
    initializeAgentLogging(!app.isPackaged, nativeLog);
    if (app.isPackaged) process.env.XIAOWEI_AGENT_BIN_DIR = join(process.resourcesPath, "bin");
    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() === "window") attachRendererLogging(contents, logs.renderer);
    });
    console.info("Application starting", {
      version: app.getVersion(),
      logs: paths.logs,
      isolationTag: identity.tag,
    });
    app.on("will-quit", () => console.info("Application stopping"));
    app.on(
      "second-instance",
      process.platform === "darwin" ? ordinaryWindows.activate : launcher.show,
    );
    app
      .whenReady()
      .then(async () => {
        ordinaryWindows.initialize();
        installMenu(async () => {
          await settingsWindow.open();
        });
        const models = await loadConfig(identity.tag ? {} : process.env, paths.models);
        console.debug("Application module paths resolved", {
          agent: paths.xiaoweiAgentRootDir,
          models: models.path,
        });
        gateway = await createApplicationGateway(
          paths.clipboard,
          paths.database,
          paths.appIcons,
          paths.xiaoweiAgentRootDir,
          paths.auth,
          {
            development: !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL),
            platform: process.platform,
            useDefaultShortcuts: !identity.tag,
            openExternal: (url) => shell.openExternal(url),
            writeText: (text) => clipboard.writeText(text),
            async restart() {
              const path = join(app.getAppPath(), ".rs");
              const file = await open(path, "a");
              await file.close();
              const now = new Date();
              await utimes(path, now, now);
            },
            resetPosition(window) {
              const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
              positionLauncher(window, workArea);
            },
            modeChanged(mode) {
              launcher.modeChanged(mode);
            },
            pinState: launcher.pinState,
            openSettings: settingsWindow.open,
            windowGeneration: launcher.generation,
            async dismiss(window, restore) {
              if (!launcher.owns(window)) throw new Error("Not a launcher window");
              await launcher.dismiss(restore);
            },
            async hideWindow(window) {
              if (!launcher.owns(window)) throw new Error("Window has no focus session");
              if (!(await launcher.dismiss(true)))
                throw new Error("Unable to restore focus; clipboard remains copied");
            },
            updateShortcuts(config) {
              shortcuts.replace(config);
            },
            checkForUpdates: updates.check,
          },
          models,
        );
        await launcher.create();
        ordinaryWindows.initialize();
        if (process.platform === "darwin") {
          tray = createTray({
            resourceDirectory,
            development: !app.isPackaged,
            showLauncher: launcher.show,
            openClipboard: () => launcher.openMode("clipboard"),
            openQuickChat: () => launcher.openMode("quick-chat"),
            getMenuAccelerators: shortcuts.getAccelerators,
            suspendShortcutsForMenu: shortcutRegistry.suspendForMenu,
            openSettings: settingsWindow.open,
            quit: () => app.quit(),
          });
        }
        const searchWarmup = setTimeout(() => {
          void initializeSearch().catch((error: unknown) =>
            console.error("Search index initialization failed", error),
          );
        }, 1000);
        searchWarmup.unref();
        app.once("before-quit", () => clearTimeout(searchWarmup));
        shortcuts.registerInitial(
          shortcutConfig((await gateway.settings.get(create(EmptySchema))).shortcuts),
        );
        if (process.platform === "darwin" || (!app.isPackaged && process.platform === "linux")) {
          inspect = await startApplicationInspect({
            source: app.isPackaged
              ? { kind: "app", path: join(dirname(process.execPath), "../..") }
              : { kind: "workspace", path: join(app.getAppPath(), "..") },
            version: app.getVersion(),
            appPath: app.getAppPath(),
            dataPath: paths.electronRootDir,
            status: () => ({
              applicationActive: process.platform === "darwin" ? app.isActive() : undefined,
              launcher: launcher.snapshot(),
              dock: ordinaryWindows.snapshot(),
            }),
            windows: () =>
              windowSnapshots(BrowserWindow.getAllWindows(), (window) => {
                if (launcher.owns(window)) return "launcher";
                if (settingsWindow.owns(window)) return "settings";
                return "other";
              }),
            shortcuts: shortcuts.snapshot,
            showLauncher: launcher.showMode,
            hideLauncher: launcher.hideAndRestore,
            setLauncherPinned: launcher.setPinned,
          }).catch((error: unknown) => {
            console.error("Inspect startup failed", error);
            return undefined;
          });
        }
        app.on("activate", ordinaryWindows.activate);
        updates.start();
      })
      .catch((error: unknown) => {
        console.error("Application startup failed", error);
        app.quit();
      });
  }

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    if (gateway && !shutdownComplete) {
      event.preventDefault();
      void closeApplication().finally(() => {
        shutdownComplete = true;
        app.quit();
      });
    } else {
      launcher.prepareQuit();
      ordinaryWindows.close();
      tray?.close();
    }
  });
  app.on("will-quit", () => {
    updates.close();
    shortcuts.close();
    shortcutRegistry.close();
    globalShortcut.unregisterAll();
  });
}
