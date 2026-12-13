import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const mobile = join(root, "mobile");
export const config = JSON.parse(readFileSync(join(mobile, "nsh.json"), "utf8"));
export const nshVersion = config.nsh.replace(/^=/, "");
export const nshDirectory = join(root, "target/mobile-tools", `nsh-v${nshVersion}`);
export const localNsh = join(nshDirectory, "nsh/bin/nsh");

export function nshCommand() {
  if (process.env.XIAOWEI_NSH_BIN) return process.env.XIAOWEI_NSH_BIN;
  return existsSync(localNsh) ? localNsh : "nsh";
}

export function iosProfilePath(profile) {
  const path = resolve(mobile, profile);
  if (existsSync(path)) return path;

  const directories = [
    join(homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles"),
    join(homedir(), "Library/MobileDevice/Provisioning Profiles"),
  ];
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(profile);
  const key = uuid ? "UUID" : "Name";
  const matches = [];
  for (const directory of directories) {
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(".mobileprovision")) continue;
      const candidate = join(directory, file);
      const plist = spawnSync("security", ["cms", "-D", "-i", candidate]);
      if (plist.status !== 0) continue;
      const field = spawnSync("plutil", ["-extract", key, "raw", "-"], {
        input: plist.stdout,
        encoding: "utf8",
      });
      if (field.status !== 0) continue;
      const value = field.stdout.trim();
      if (uuid ? value.toLowerCase() === profile.toLowerCase() : value === profile) {
        matches.push(candidate);
      }
    }
  }
  if (!matches.length) throw new Error(`找不到指定的 iOS 描述文件：${profile}`);
  if (matches.length > 1) {
    throw new Error(`多个 iOS 描述文件匹配 ${profile}，请指定文件路径。`);
  }
  return matches[0];
}

export function androidEnvironment() {
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  const env = { ...process.env, ANDROID_HOME: sdk };
  const studioJdk = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
  if (!env.JAVA_HOME && existsSync(join(studioJdk, "bin/java"))) env.JAVA_HOME = studioJdk;
  return env;
}

export function androidTools(env = androidEnvironment()) {
  const sdk = env.ANDROID_HOME;
  const adb = join(sdk, "platform-tools", "adb");
  if (!existsSync(adb)) throw new Error(`Android SDK 缺少 Platform-Tools：${sdk}`);
  return { adb, emulator: join(sdk, "emulator", "emulator"), env };
}
