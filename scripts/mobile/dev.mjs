import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { prepareMobile } from "./prepare.mjs";
import { config, iosProfilePath, mobile } from "./toolchain.mjs";

function output(program, args, options) {
  return execFileSync(program, args, {
    cwd: mobile,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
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
      const response = output(adb, ["-s", id, "emu", "avd", "name"], { timeout: 3000 });
      const [title] = response.split(/\r?\n/);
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

function iosSigningArgs() {
  const signingFile = join(mobile, ".ios-signing.json");
  const local = existsSync(signingFile) ? JSON.parse(readFileSync(signingFile, "utf8")) : {};
  const sign = process.env.XIAOWEI_IOS_SIGN ?? local.sign;
  const profile = process.env.XIAOWEI_IOS_PROFILE ?? local.profile;
  if (!sign || !profile) {
    throw new Error("iOS 真机需在 mobile/.ios-signing.json 配置 sign 和 profile。");
  }
  return ["--sign", sign, "--profile", iosProfilePath(profile)];
}

function installRelease(nsh, device, physicalIOS, tools) {
  const directory = mkdtempSync(join(tmpdir(), "xiaowei-release-"));
  const options = { cwd: mobile, stdio: "inherit", env: tools?.env };
  try {
    if (!physicalIOS) {
      const target = tools ? "android" : "ios-simulator";
      const args = ["package", ".", "--target", target, "--run", "--device", device];
      if (tools) {
        const abi = output(tools.adb, ["-s", device, "shell", "getprop", "ro.product.cpu.abi"]);
        args.push("--abi", abi);
      }
      execFileSync(nsh, [...args, "-o", directory], options);
      return;
    }

    // NSH's --run only supports simulators on iOS. Install the signed app from the IPA.
    const args = ["package", ".", "--target", "ios", ...iosSigningArgs(), "-o", directory];
    execFileSync(nsh, args, options);
    const ipa = readdirSync(directory).find((name) => name.endsWith(".ipa"));
    if (!ipa) throw new Error("iOS 构建缺少 IPA 产物。");
    execFileSync("ditto", ["-x", "-k", join(directory, ipa), directory], options);

    const payload = join(directory, "Payload");
    const bundle = readdirSync(payload).find((name) => name.endsWith(".app"));
    if (!bundle) throw new Error("iOS 安装包缺少 App。");
    const app = join(payload, bundle);
    execFileSync(
      "xcrun",
      ["devicectl", "device", "install", "app", "--device", device, app],
      options,
    );
    execFileSync(
      "xcrun",
      [
        "devicectl",
        "device",
        "process",
        "launch",
        "--terminate-existing",
        "--device",
        device,
        config.id,
      ],
      options,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function runMobileDevelopment(
  launch,
  { input = process.stdin, signals = process, print = console.log, spawnProcess = spawn } = {},
) {
  const wasRaw = input.isRaw;
  const stopSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const terminalEvents = ["end", "close", "error"];
  let child;
  let stopping = false;
  let restarting = false;
  let wake;

  async function run(program, args, options) {
    child = spawnProcess(program, args, {
      cwd: mobile,
      stdio: ["ignore", "inherit", "inherit"],
      ...options,
    });
    try {
      const [code, signal] = await once(child, "close");
      if (code !== 0 || stopping || restarting) {
        throw new Error(`${program} 已退出（${signal ?? code}）`);
      }
    } finally {
      child = undefined;
    }
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    child?.kill("SIGINT");
    wake?.();
  }

  function onKey(text, key) {
    if (key?.ctrl && key.name === "c") return stop();
    if (text !== "r" || key?.meta || key?.ctrl || stopping || restarting) return;
    restarting = true;
    child?.kill("SIGINT");
    wake?.();
  }

  for (const signal of stopSignals) signals.on(signal, stop);
  if (input.isTTY) {
    for (const event of terminalEvents) input.on(event, stop);
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", onKey);
    input.resume();
    print("按 r 重新编译并启动，按 Ctrl+C 退出。");
  }
  try {
    while (!stopping) {
      restarting = false;
      try {
        await launch(run);
      } catch (error) {
        if (stopping || restarting) continue;
        if (!input.isTTY) throw error;
        print(`${error.message}，按 r 重试。`);
      }
      if (!input.isTTY || stopping) break;
      if (!restarting) {
        await new Promise((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    for (const signal of stopSignals) signals.off(signal, stop);
    if (input.isTTY) {
      for (const event of terminalEvents) input.off(event, stop);
      input.off("keypress", onKey);
      input.pause();
      if (!input.destroyed) input.setRawMode(Boolean(wasRaw));
    }
  }
}

async function main([platform, ...args]) {
  const release = args.includes("--release");
  if (release) args.splice(args.indexOf("--release"), 1);
  const [argument = ""] = args;
  const reselect = argument === "-s";
  if (
    !["ios", "android"].includes(platform) ||
    args.length > 1 ||
    (argument.startsWith("-") && !reselect)
  ) {
    throw new Error("用法：just ios|android [--release] [设备 ID、AVD 名称或 -s]");
  }
  const { nsh, tools } = prepareMobile(platform);
  const file = join(mobile, `.${platform}-device-id`);
  const target = reselect ? "" : argument.trim() || savedTarget(file);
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
  if (release) {
    installRelease(nsh, device, choice.physical, tools);
    return;
  }

  await runMobileDevelopment(async (run) => {
    const args = ["run", ".", "--target", platform, "--device", device];
    if (choice.physical) args.push(...iosSigningArgs());
    if (tools) {
      output(tools.adb, ["-s", device, "reverse", "tcp:10001", "tcp:10001"], { env: tools.env });
      console.log(`Android ${device} 已转发本地服务器端口 10001`);
    }
    await run(nsh, args, { env: tools?.env });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.status || 1;
  }
}
