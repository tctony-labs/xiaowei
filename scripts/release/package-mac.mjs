import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { rgVersion } from "../embedded-rg.mjs";
import { macPackageConfig } from "./mac-package-config.mjs";
import {
  notarizeApp,
  notarizeDmg,
  runStapler,
  signingConfiguration,
  verifyDeltaSigning,
  verifySignedCode,
} from "./signing.mjs";
import { desktopDirectory, ensureSparkle, publicKey, run } from "./sparkle.mjs";

export function packageMac({
  signed = false,
  directoryOnly = false,
  tag,
  localVersion,
  key,
  build = true,
  stage = "all",
} = {}) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("macOS packaging must run on an Apple Silicon Mac");
  }
  if (!["all", "app", "dmg", "notarize", "zip"].includes(stage))
    throw new Error(`Unknown packaging stage: ${stage}`);
  if (stage === "notarize" && !signed) throw new Error("Notarization requires signed packaging");
  if (stage !== "all" && directoryOnly)
    throw new Error("directoryOnly cannot be combined with a packaging stage");

  const pkg = JSON.parse(readFileSync(join(desktopDirectory, "package.json"), "utf8"));
  const config = macPackageConfig({ tag, signed, version: pkg.version, localVersion });
  const { version, output, productName: name, updateFeed } = config;
  key = updateFeed ? publicKey(key ?? process.env.SPARKLE_ED_PUBLIC_KEY) : undefined;

  let steps = ["app"];
  if (!directoryOnly) steps = ["app", "dmg", ...(signed ? ["notarize"] : []), "zip"];
  if (stage !== "all") steps = [stage];
  if (signed && (steps.includes("app") || steps.includes("dmg"))) signingConfiguration();
  const signingTeam = signed ? process.env.APPLE_TEAM_ID : undefined;
  const app = join(output, "mac-arm64", `${name}.app`);
  const dmg = join(output, `${name}-${version}-arm64.dmg`);
  const archive = join(output, `${name}-${version}-arm64.zip`);
  const verification = { app, config, key, signed, signingTeam };
  let inspectBinary;

  if (steps.includes("app")) {
    if (updateFeed) ensureSparkle();
    run(process.execPath, [fileURLToPath(new URL("../embedded-rg.mjs", import.meta.url))]);
    const built = run(
      "cargo",
      ["build", "--locked", "--release", "-p", "xiaowei-inspect", "--message-format=json"],
      { cwd: join(desktopDirectory, ".."), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    inspectBinary = (built.stdout ?? "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.target?.name === "xiaowei-inspect" && entry.executable)?.executable;
    if (!inspectBinary) throw new Error("Cargo did not report the inspect CLI executable");
    if (build) {
      run("pnpm", ["--filter", "./crates/*/napi", "--workspace-concurrency=1", "run", "build"], {
        cwd: join(desktopDirectory, ".."),
      });
      run("pnpm", ["build"]);
    }
  } else {
    verifyPackagedApp(verification);
  }

  const builderEnv = {
    ...process.env,
    SPARKLE_ED_PUBLIC_KEY: key ?? "",
    XIAOWEI_MAC_TAG: tag ?? "",
    XIAOWEI_MAC_SIGNED: signed ? "1" : "0",
    XIAOWEI_LOCAL_UPDATE_VERSION: localVersion ?? "",
    ...(inspectBinary ? { XIAOWEI_INSPECT_BINARY: inspectBinary } : {}),
    CSC_IDENTITY_AUTO_DISCOVERY: signed ? "true" : "false",
  };
  if (!signed) {
    for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME"]) delete builderEnv[name];
  }
  // Use explicit Apple ID credentials only in our single notarization submission.
  for (const name of [
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "APPLE_KEYCHAIN",
    "APPLE_KEYCHAIN_PROFILE",
  ]) {
    delete builderEnv[name];
  }

  for (const step of steps) {
    console.info(`macOS arm64 ${version}: ${step}; signing=${signed ? "Developer ID" : "ad-hoc"}`);
    if (step === "notarize") {
      verifySignedCode(dmg, signingTeam, false);
      notarizeDmg(dmg, app);
      console.info("macOS packaging stage complete: notarize");
      continue;
    }
    if (step === "zip" && signed) {
      // A separate CI step must never archive an app without its notarization ticket.
      runStapler("validate", app);
      run("spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
    }

    if (step === "zip") {
      // Archive the stapled app directly; do not rebuild or re-sign either distribution artifact.
      run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, archive]);
    } else {
      run(
        "pnpm",
        [
          "exec",
          "electron-builder",
          "--config",
          "electron-builder.mac.cjs",
          "--mac",
          ...(step === "dmg" ? ["dmg"] : []),
          "--arm64",
          "--publish",
          "never",
          ...(step === "app" ? ["--dir"] : ["--prepackaged", app]),
        ],
        { env: builderEnv },
      );
    }

    if (step === "app") verifyPackagedApp(verification);
    if (step === "dmg" && signed) verifySignedCode(dmg, signingTeam, false);
    console.info(`macOS packaging stage complete: ${step}`);
  }

  // Directory-only packaging has no DMG; submit the app once via a temporary ZIP.
  if (directoryOnly && signed) notarizeApp(app);
  if (!tag && (steps.includes("zip") || directoryOnly)) {
    run(process.execPath, [fileURLToPath(new URL("./debug-symbols.mjs", import.meta.url)), app]);
  }
  return { app, version, output, archive, dmg };
}

function verifyPackagedApp({ app, config, key, signed, signingTeam }) {
  const { appId, version, updateFeed } = config;
  run(process.execPath, [
    fileURLToPath(new URL("./verify-package-content.mjs", import.meta.url)),
    app,
    ...(config.tag ? [config.tag] : []),
  ]);
  run("codesign", ["--verify", "--deep", "--strict", app]);
  verifyDeltaSigning(app);
  const expectedInfo = {
    CFBundleIdentifier: appId,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
  };
  if (updateFeed) {
    Object.assign(expectedInfo, {
      SUFeedURL: updateFeed,
      SUPublicEDKey: key,
      SURequireSignedFeed: "true",
      SUVerifyUpdateBeforeExtraction: "true",
    });
  }
  for (const [key, expected] of Object.entries(expectedInfo)) {
    const result = spawnSync(
      "/usr/libexec/PlistBuddy",
      ["-c", `Print :${key}`, join(app, "Contents/Info.plist")],
      {
        encoding: "utf8",
      },
    );
    if (result.status !== 0 || result.stdout.trim() !== expected)
      throw new Error(`Packaged ${key} mismatch`);
  }
  const require = createRequire(import.meta.url);
  const inspect = join(app, "Contents/Resources/bin/xiaowei-inspect");
  run("lipo", [inspect, "-verify_arch", "arm64"]);
  run("codesign", ["--verify", "--strict", inspect]);
  if (signed) verifySignedCode(inspect, signingTeam);
  verifySystemDependencies(inspect, "xiaowei-inspect");
  for (const option of ["--help", "--version"]) {
    const probe = run(inspect, [option], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (!probe.stdout.includes("xiaowei-inspect")) {
      throw new Error(`Packaged inspect CLI failed ${option} acceptance`);
    }
  }
  const skill = run(inspect, ["skill"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const skillPath = join(desktopDirectory, "inspect", "skills", "xiaowei-inspect", "SKILL.md");
  if (skill.stdout !== readFileSync(skillPath, "utf8")) {
    throw new Error("Packaged inspect CLI failed embedded skill acceptance");
  }
  const ripgrep = join(app, "Contents/Resources/bin/rg");
  run("lipo", [ripgrep, "-verify_arch", "arm64"]);
  run("codesign", ["--verify", "--strict", ripgrep]);
  if (signed) verifySignedCode(ripgrep, signingTeam);
  verifySystemDependencies(ripgrep, "rg");
  const rgProbe = run(ripgrep, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (!rgProbe.stdout?.split("\n")[0].startsWith(`ripgrep ${rgVersion} `)) {
    throw new Error("Packaged rg version mismatch");
  }
  for (const name of ["xiaowei-agent", "xiaowei-rust"]) {
    const binary = join(
      app,
      "Contents/Resources/app.asar.unpacked/node_modules",
      name,
      `${name}.darwin-arm64.node`,
    );
    run("lipo", [binary, "-verify_arch", "arm64"]);
    if (signed) verifySignedCode(binary, signingTeam);
    verifySystemDependencies(binary, name);
    const addon = require(binary);
    if (name === "xiaowei-rust" && typeof addon.SparkleUpdater !== "function") {
      throw new Error("Packaged platform addon does not export SparkleUpdater");
    }
    console.info(`Packaged native module loaded: ${name}`);
  }
  if (signed) {
    for (const code of [
      app,
      join(app, "Contents/Frameworks/Electron Framework.framework"),
      join(app, "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"),
      join(app, "Contents/Frameworks/Sparkle.framework"),
      join(app, "Contents/Frameworks/Sparkle.framework/Versions/B/Autoupdate"),
      join(app, "Contents/Frameworks/Sparkle.framework/Versions/B/Updater.app"),
      join(app, "Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices/Installer.xpc"),
      join(app, "Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices/Downloader.xpc"),
    ]) {
      verifySignedCode(code, signingTeam);
    }
    console.info(`Developer ID signatures and hardened runtime verified: team=${signingTeam}`);
  }
  console.info("Packaged app and CLI signatures, versions and native runtime verified");
}

function verifySystemDependencies(binary, name) {
  const dependencies = spawnSync("otool", ["-l", binary], { encoding: "utf8" });
  if (dependencies.status !== 0) throw new Error(`Cannot inspect native dependencies: ${name}`);
  for (const command of dependencies.stdout.split("Load command ")) {
    // LC_ID_DYLIB names the addon itself; it is not a dependency from the build machine.
    if (!/cmd LC_(?:LOAD|LOAD_WEAK|REEXPORT|LAZY_LOAD|LOAD_UPWARD)_DYLIB\n/.test(command)) continue;
    const dependency = command.match(/\bname (.+?) \(offset \d+\)/)?.[1];
    if (
      dependency &&
      !dependency.startsWith("/usr/lib/") &&
      !dependency.startsWith("/System/Library/")
    ) {
      throw new Error(`Unexpected non-system native dependency in ${name}: ${dependency}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      signed: { type: "boolean" },
      dir: { type: "boolean" },
      tag: { type: "string", multiple: true },
    },
  });
  if (values.tag?.length > 1) throw new Error("Specify only one isolation tag");
  packageMac({ signed: values.signed, directoryOnly: values.dir, tag: values.tag?.[0] });
}
