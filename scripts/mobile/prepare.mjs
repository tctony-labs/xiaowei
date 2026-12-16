import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  androidEnvironment,
  androidTools,
  config,
  localNsh,
  mobile,
  nshCommand,
  nshDirectory,
  nshVersion,
} from "./toolchain.mjs";

const checksums = {
  "0.10.0": {
    "macos-arm64": "023f7b2d5c6fa2cc8d4bfe7e65810424234bdd0b3eb4f2f7d0f4dfec96026301",
    "macos-x86_64": "e50753a0232b90156100cb08f211113f7cc736a37411e76653791b00cf420753",
    "linux-arm64": "0643a527b37af73b76e7ca6bd15b98c90bbebc010be6221e6d6731ef1c556025",
    "linux-x86_64": "e3cf02629ba3efc781f76a60a29b7a85d89c5fba700dc868f346136f987e7f01",
  },
};

function run(command, args, env) {
  execFileSync(command, args, { cwd: mobile, stdio: "inherit", env });
}

function matchesVersion(command) {
  const result = spawnSync(command, ["--version"], { cwd: mobile, encoding: "utf8" });
  return result.status === 0 && /^nsh (\S+)/.exec(result.stdout)?.[1] === nshVersion;
}

function installNsh() {
  const os = process.platform === "darwin" ? "macos" : process.platform;
  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const host = `${os}-${arch}`;
  const expected = checksums[nshVersion]?.[host];
  if (!expected) {
    throw new Error(`缺少 NSH ${nshVersion} 的 ${host} 校验值，请设置 XIAOWEI_NSH_BIN。`);
  }
  const base = `https://github.com/longbridge/nsh/releases/download/v${nshVersion}`;
  const cache = dirname(nshDirectory);
  mkdirSync(cache, { recursive: true });
  const staging = mkdtempSync(join(cache, ".nsh-"));
  try {
    const archive = join(staging, "nsh.tar.gz");
    console.log(`下载 NSH ${nshVersion} (${host})`);
    run("curl", [
      "-fsSL",
      "--retry",
      "2",
      "--connect-timeout",
      "15",
      "--max-time",
      "600",
      "-o",
      archive,
      `${base}/nsh-${host}.tar.gz`,
    ]);
    if (createHash("sha256").update(readFileSync(archive)).digest("hex") !== expected) {
      throw new Error("NSH 下载包 SHA-256 校验失败。");
    }
    run("tar", ["-xzf", archive, "-C", staging]);
    if (!matchesVersion(join(staging, "nsh/bin/nsh"))) {
      throw new Error(`下载的 NSH 与 ${nshVersion} 不匹配。`);
    }
    mkdirSync(nshDirectory, { recursive: true });
    const destination = join(nshDirectory, "nsh");
    if (existsSync(destination)) renameSync(destination, join(staging, "old"));
    renameSync(join(staging, "nsh"), destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function prepareNsh(platform) {
  let command = nshCommand();
  if (!matchesVersion(command)) {
    if (process.env.XIAOWEI_NSH_BIN) {
      throw new Error(`XIAOWEI_NSH_BIN 需指向可运行的 NSH ${nshVersion}：${command}`);
    }
    installNsh();
    command = localNsh;
  }
  console.log(`检查 NSH ${nshVersion} 的 ${platform} 运行时`);
  run(command, ["component", "add", platform]);
  return command;
}

function prepareRust(platform) {
  const simulator = process.arch === "arm64" ? "aarch64-apple-ios-sim" : "x86_64-apple-ios";
  const targets =
    platform === "ios"
      ? ["aarch64-apple-ios", simulator]
      : ["aarch64-linux-android", "armv7-linux-androideabi", "x86_64-linux-android"];
  const installed = execFileSync("rustup", ["target", "list", "--installed"], {
    cwd: mobile,
    encoding: "utf8",
  });
  const current = new Set(installed.trim().split(/\s+/));
  const missing = targets.filter((target) => !current.has(target));
  if (missing.length) run("rustup", ["target", "add", ...missing]);
}

function hasVersion(directory, file) {
  return (
    existsSync(directory) &&
    readdirSync(directory).some((version) => existsSync(join(directory, version, file)))
  );
}

function missingAndroidPackages(env) {
  const sdk = env.ANDROID_HOME;
  const api = config.android.targetSdk;
  const missing = [];
  if (!existsSync(join(sdk, "platform-tools/adb"))) missing.push("platform-tools");
  if (!existsSync(join(sdk, `platforms/android-${api}/android.jar`))) {
    missing.push(`platforms;android-${api}`);
  }
  if (!hasVersion(join(sdk, "build-tools"), "aapt2")) {
    missing.push(`build-tools;${api}.0.0`);
  }
  const ndk = env.ANDROID_NDK_HOME || env.ANDROID_NDK_ROOT;
  if (ndk && !existsSync(join(ndk, "toolchains/llvm"))) {
    throw new Error(`请检查 Android NDK 路径：${ndk}`);
  }
  if (!ndk && !hasVersion(join(sdk, "ndk"), "toolchains/llvm")) {
    missing.push("ndk;28.2.13676358");
  }
  return missing;
}

function prepareAndroid() {
  const env = androidEnvironment();
  const javac = env.JAVA_HOME ? join(env.JAVA_HOME, "bin/javac") : "javac";
  if (spawnSync(javac, ["-version"], { env }).status !== 0) {
    throw new Error("Android 开发需要 JDK，请安装 JDK 或设置 JAVA_HOME。");
  }
  const missing = missingAndroidPackages(env);
  if (missing.length) {
    const manager = join(env.ANDROID_HOME, "cmdline-tools/latest/bin/sdkmanager");
    const command = existsSync(manager) ? manager : "sdkmanager";
    console.log(`安装 Android SDK 组件：${missing.join(", ")}`);
    try {
      run(command, [`--sdk_root=${env.ANDROID_HOME}`, ...missing], env);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error("未找到 sdkmanager，请安装 Android SDK Command-line Tools。");
    }
    const remaining = missingAndroidPackages(env);
    if (remaining.length) {
      throw new Error(`Android SDK 仍缺少 ${remaining.join(", ")}，请检查安装结果和许可。`);
    }
  }
  return androidTools(env);
}

export function prepareMobile(platform) {
  if (platform === "ios") {
    const sdk = spawnSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"]);
    if (sdk.status !== 0) throw new Error("请安装并选用包含 iOS SDK 的 Xcode。");
  }
  const tools = platform === "android" ? prepareAndroid() : null;
  prepareRust(platform);
  return { nsh: prepareNsh(platform), tools };
}
