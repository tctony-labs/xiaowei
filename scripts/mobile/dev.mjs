import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { androidTools, mobile, nshCommand } from "./toolchain.mjs";

function output(program, args, options) {
  return execFileSync(program, args, {
    cwd: mobile,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

function run(program, args, options) {
  execFileSync(program, args, { cwd: mobile, stdio: "inherit", ...options });
}

function savedTarget(file) {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

async function selectTarget(options) {
  if (!options.length) throw new Error("没有找到可用设备，请先连接真机或创建模拟器。");
  if (options.length === 1) return options[0];
  if (!process.stdin.isTTY) throw new Error("请传入一个设备 ID 或模拟器名称。");

  for (const [index, { id, name }] of options.entries()) {
    console.error(`${index + 1}. ${name} (${id})`);
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question("选择设备编号：");
    const selected = options[Number(answer.trim()) - 1];
    if (!selected) throw new Error("未选中设备。");
    return selected;
  } finally {
    prompt.close();
  }
}

function iosDevices() {
  const { devices } = JSON.parse(
    output("xcrun", ["simctl", "list", "devices", "available", "--json"]),
  );
  const simulators = Object.entries(devices)
    .filter(([runtime]) => runtime.includes(".iOS-"))
    .flatMap(([runtime, entries]) => {
      const version = runtime.split(".iOS-").at(-1).replaceAll("-", ".");
      return entries.map(({ udid, name, state }) => ({
        id: udid,
        name: `${name} · iOS ${version}`,
        alias: name,
        ready: state === "Booted",
      }));
    });

  const directory = mkdtempSync(join(tmpdir(), "xiaowei-ios-"));
  try {
    const path = join(directory, "devices.json");
    output("xcrun", ["devicectl", "list", "devices", "--json-output", path], { timeout: 6000 });
    const { result } = JSON.parse(readFileSync(path, "utf8"));
    const phones = result.devices
      .filter(
        ({ hardwareProperties, connectionProperties }) =>
          hardwareProperties.reality === "physical" &&
          hardwareProperties.platform === "iOS" &&
          connectionProperties.pairingState === "paired" &&
          connectionProperties.tunnelState !== "unavailable",
      )
      .map(({ hardwareProperties, deviceProperties }) => ({
        id: hardwareProperties.udid,
        name: deviceProperties.name,
        alias: deviceProperties.name,
        physical: true,
        ready: true,
      }));
    return [...phones, ...simulators];
  } catch {
    return simulators;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function connectedAndroid(adb) {
  return output(adb, ["devices", "-l"])
    .split("\n")
    .flatMap((line) => {
      const match = /^(\S+)\s+device(?:\s|$)/.exec(line);
      if (!match) return [];
      const id = match[1];
      const name = /\bmodel:(\S+)/.exec(line)?.[1] ?? id;
      return [{ id, name, ready: true }];
    });
}

function runningAvd(adb, name) {
  for (const { id } of connectedAndroid(adb)) {
    if (!id.startsWith("emulator-")) continue;
    try {
      const [title] = output(adb, ["-s", id, "emu", "avd", "name"], { timeout: 3000 }).split("\n");
      if (title === name) return id;
    } catch {
      // A device can disconnect between discovery and reading its name.
    }
  }
}

async function bootAndroid(tools, name) {
  let launchError;
  if (!runningAvd(tools.adb, name)) {
    const child = spawn(tools.emulator, ["-avd", name], {
      detached: true,
      env: tools.env,
      stdio: "ignore",
    });
    child.once("error", (error) => {
      launchError = error;
    });
    child.unref();
  }

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    const id = runningAvd(tools.adb, name);
    if (id && output(tools.adb, ["-s", id, "shell", "getprop", "sys.boot_completed"]) === "1") {
      return id;
    }
    await delay(1000);
  }
  throw new Error(`Android 模拟器 ${name} 未在两分钟内启动完成。`);
}

function runIosDevice(nsh, device) {
  const signingFile = join(mobile, ".ios-signing.json");
  const local = existsSync(signingFile) ? JSON.parse(readFileSync(signingFile, "utf8")) : {};
  const sign = process.env.XIAOWEI_IOS_SIGN ?? local.sign;
  const profile = process.env.XIAOWEI_IOS_PROFILE ?? local.profile;
  if (!sign || !profile) {
    throw new Error("iOS 真机需在 mobile/.ios-signing.json 配置 sign 和 profile。");
  }
  const config = JSON.parse(readFileSync(join(mobile, "nsh.json"), "utf8"));
  const directory = mkdtempSync(join(tmpdir(), "xiaowei-ipa-"));
  try {
    run(nsh, [
      "package",
      ".",
      "--target",
      "ios",
      "--sign",
      sign,
      "--profile",
      profile,
      "-o",
      directory,
    ]);
    const ipa = readdirSync(directory).find((name) => name.endsWith(".ipa"));
    if (!ipa) throw new Error("iOS 构建缺少 IPA 产物。");
    run("ditto", ["-x", "-k", join(directory, ipa), directory]);
    const payload = join(directory, "Payload");
    const bundle = readdirSync(payload).find((name) => name.endsWith(".app"));
    if (!bundle) throw new Error("iOS 安装包缺少 App。");
    const app = join(payload, bundle);
    run("xcrun", ["devicectl", "device", "install", "app", "--device", device, app]);
    run("xcrun", ["devicectl", "device", "process", "launch", "--device", device, config.id]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main([platform, argument = "", ...extra]) {
  if (!["ios", "android"].includes(platform) || extra.length) {
    throw new Error("用法：just ios [设备 ID | -s] 或 just android [设备 ID、AVD 名称或 -s]");
  }
  const nsh = nshCommand();
  const reselect = argument === "-s";
  const file = join(mobile, `.${platform}-device-id`);
  const target = reselect ? "" : argument.trim() || savedTarget(file);
  const tools = platform === "android" ? androidTools() : null;
  const options = tools ? connectedAndroid(tools.adb) : iosDevices();
  if (tools && existsSync(tools.emulator)) {
    const names = output(tools.emulator, ["-list-avds"]).split(/\r?\n/).filter(Boolean);
    options.push(
      ...names
        .filter((name) => !runningAvd(tools.adb, name) || target === name)
        .map((name) => ({ id: name, name: `Android 模拟器 ${name}`, avd: true })),
    );
  }
  const available = options.filter(({ ready }) => ready);
  const choice = target
    ? options.find(({ id, alias }) => id.toLowerCase() === target.toLowerCase() || alias === target)
    : await selectTarget(!reselect && available.length === 1 ? available : options);
  if (!choice) throw new Error(`未找到设备 ${target}。请运行 just ${platform} -s 重新选择。`);

  const device = choice.avd ? await bootAndroid(tools, choice.id) : choice.id;
  writeFileSync(file, `${choice.id}\n`);
  if (choice.physical) {
    runIosDevice(nsh, device);
  } else {
    run(nsh, ["run", ".", "--target", platform, "--device", device], { env: tools?.env });
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(
    error.code === "ENOENT" && error.syscall?.includes("nsh")
      ? "未找到 NSH 0.8.1，请安装后重试。"
      : error.message,
  );
  process.exitCode = error.status || 1;
}
