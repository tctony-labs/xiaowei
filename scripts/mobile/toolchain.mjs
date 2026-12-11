import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const mobile = join(root, "mobile");

export function nshCommand() {
  if (process.env.XIAOWEI_NSH_BIN) return process.env.XIAOWEI_NSH_BIN;
  const local = join(root, "target/mobile-tools/nsh-v0.8.1/nsh/bin/nsh");
  return existsSync(local) ? local : "nsh";
}

export function androidTools() {
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  const adb = join(sdk, "platform-tools", "adb");
  if (!existsSync(adb)) throw new Error(`Android SDK 缺少 Platform-Tools：${sdk}`);
  const env = { ...process.env, ANDROID_HOME: sdk };
  const studioJdk = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
  if (!env.JAVA_HOME && existsSync(join(studioJdk, "bin/java"))) env.JAVA_HOME = studioJdk;
  return { adb, emulator: join(sdk, "emulator", "emulator"), env };
}
