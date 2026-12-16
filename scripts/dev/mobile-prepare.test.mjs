import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { mobile, nshVersion, root } from "../mobile/toolchain.mjs";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "xiaowei-mobile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(join(root, "justfile"), join(cwd, "justfile"));
  cpSync(join(root, "scripts/mobile"), join(cwd, "scripts/mobile"), { recursive: true });
  mkdirSync(join(cwd, "mobile"));
  copyFileSync(join(mobile, "nsh.json"), join(cwd, "mobile/nsh.json"));

  function stub(name, body) {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\nset -eu\necho "${name} $*" >> "$LOG"\n${body}\n`, {
      mode: 0o755,
    });
  }
  stub(
    "bin/pnpm",
    `
    mkdir -p node_modules .husky/_
    touch node_modules/.modules.yaml .husky/_/pre-commit
  `,
  );
  stub(
    "bin/rustup",
    `
    if [ "$2" = list ]; then
      cat "$LOG.targets"
    else
      shift 2
      printf '%s\\n' "$@" >> "$LOG.targets"
    fi
  `,
  );
  stub("bin/nsh", `if [ "$1" = --version ]; then echo "nsh ${nshVersion} (test)"; fi`);
  stub(
    "bin/xcrun",
    `
    if [ "$1" = devicectl ]; then exit 1; fi
    echo '{"devices":{"test.iOS-17":[{"udid":"sim","name":"iPhone","state":"Booted"}]}}'
  `,
  );
  stub("bin/javac", "exit 0");
  stub(
    "sdk/platform-tools/adb",
    `
    if [ "$*" = "-s phone shell getprop ro.product.cpu.abi" ]; then
      echo arm64-v8a
    else
      echo 'phone device model:Pixel'
    fi
  `,
  );
  stub(
    "sdk/cmdline-tools/latest/bin/sdkmanager",
    `
    cd "$ANDROID_HOME"
    mkdir -p platforms/android-36 build-tools/36 ndk/28/toolchains/llvm
    touch platforms/android-36/android.jar build-tools/36/aapt2
  `,
  );

  const env = {
    ...process.env,
    PATH: `${cwd}/bin:${process.env.PATH}`,
    LOG: join(cwd, "calls"),
    XIAOWEI_NSH_BIN: "",
    XIAOWEI_IOS_SIGN: undefined,
    XIAOWEI_IOS_PROFILE: undefined,
    JAVA_HOME: cwd,
    ANDROID_HOME: join(cwd, "sdk"),
    ANDROID_NDK_HOME: "",
    ANDROID_NDK_ROOT: "",
  };
  writeFileSync(`${env.LOG}.targets`, "aarch64-apple-ios\naarch64-linux-android\n");
  function start(platform, ...args) {
    writeFileSync(env.LOG, "");
    const result = spawnSync("just", [platform, ...args], { cwd, env, encoding: "utf8" });
    return { ...result, calls: readFileSync(env.LOG, "utf8") };
  }
  return { cwd, env, start, stub };
}

test("just ios and android prepare missing dependencies before starting the chosen device", (t) => {
  const { start } = fixture(t);
  const ios = start("ios", "sim");
  assert.equal(ios.status, 0, ios.stderr);
  assert.match(ios.calls, /pnpm install --frozen-lockfile/);
  assert.match(ios.calls, /rustup target add (aarch64-apple-ios-sim|x86_64-apple-ios)\n/);
  assert.match(ios.calls, /nsh component add ios[\s\S]*nsh run \. --target ios --device sim/);
  assert.doesNotMatch(ios.calls, /sdkmanager|javac|--sign|--profile/);

  const android = start("android", "phone");
  assert.equal(android.status, 0, android.stderr);
  assert.match(android.calls, /sdkmanager .*platforms;android-36 build-tools;36.0.0 ndk;/);
  assert.match(android.calls, /rustup target add armv7-linux-androideabi x86_64-linux-android/);
  assert.match(android.calls, /nsh component add android[\s\S]*nsh run \. --target android/);
  assert.doesNotMatch(android.calls, /pnpm|xcrun/);

  const repeat = start("android", "phone");
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.doesNotMatch(repeat.calls, /pnpm|rustup target add|sdkmanager|curl/);
});

test("invalid mobile options fail before choosing a device", (t) => {
  const { start } = fixture(t);
  for (const args of [["--release", "--release"], ["--rel"], ["-s", "phone"]]) {
    const result = start("ios", ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /用法/);
    assert.doesNotMatch(result.calls, /nsh|simctl/);
  }
});

test("release packages and launches without hot reload or Android port forwarding", (t) => {
  const { start } = fixture(t);
  const ios = start("ios", "--release", "sim");
  assert.equal(ios.status, 0, ios.stderr);
  assert.match(ios.calls, /nsh package \. --target ios-simulator --run --device sim/);
  assert.doesNotMatch(ios.calls, /nsh run|--sign/);

  const android = start("android", "-s", "--release");
  assert.equal(android.status, 0, android.stderr);
  assert.match(
    android.calls,
    /nsh package \. --target android --run --device phone --abi arm64-v8a/,
  );
  assert.doesNotMatch(android.calls, /nsh run|reverse/);
});

test("just ios signs both the development host and standalone app for a paired phone", (t) => {
  const { cwd, start, stub } = fixture(t);
  const phone = {
    hardwareProperties: { reality: "physical", platform: "iOS", udid: "phone" },
    connectionProperties: { pairingState: "paired", tunnelState: "connected" },
    deviceProperties: { name: "iPhone" },
  };
  const devices = JSON.stringify({ result: { devices: [phone] } });
  stub(
    "bin/xcrun",
    `
    if [ "$1" = devicectl ] && [ "$2" = list ]; then
      echo '${devices}' > "$5"
    else
      echo '{"devices":{}}'
    fi
  `,
  );

  const missing = start("ios", "phone");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /\.ios-signing\.json/);
  assert.doesNotMatch(missing.calls, /nsh run|nsh package/);

  const profile = "My App.mobileprovision";
  writeFileSync(join(cwd, "mobile", profile), "");
  writeFileSync(
    join(cwd, "mobile/.ios-signing.json"),
    JSON.stringify({ sign: "Apple Development: Test", profile }),
  );
  const result = start("ios", "phone");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.includes(
      "nsh run . --target ios --device phone --sign Apple Development: Test --profile " +
        realpathSync(join(cwd, "mobile", profile)),
    ),
  );
  assert.doesNotMatch(result.calls, /nsh package|devicectl device install/);

  const missingIpa = start("ios", "--release");
  assert.notEqual(missingIpa.status, 0);
  assert.match(missingIpa.stderr, /IPA/);
  assert.doesNotMatch(missingIpa.calls, /devicectl device install|process launch/);

  stub(
    "bin/nsh",
    `
    if [ "$1" = --version ]; then echo "nsh ${nshVersion} (test)"; fi
    if [ "$1" = package ]; then
      while [ "$1" != -o ]; do shift; done
      touch "$2/My App.ipa"
    fi
  `,
  );
  stub("bin/ditto", 'mkdir -p "$4/Payload/My App.app"');
  const release = start("ios", "--release");
  assert.equal(release.status, 0, release.stderr);
  assert.match(
    release.calls,
    /nsh package \. --target ios --sign Apple Development: Test --profile/,
  );
  assert.match(release.calls, /devicectl device install app --device phone .*Payload\/My App\.app/);
  assert.match(
    release.calls,
    /process launch --terminate-existing --device phone com\.tctony\.xiaowei/,
  );
  assert.doesNotMatch(release.calls, /nsh run/);
});

test("an invalid explicit NSH binary stops before installation or device selection", (t) => {
  const { env, start } = fixture(t);
  env.XIAOWEI_NSH_BIN = "missing-nsh-override";
  const result = start("ios", "sim");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /XIAOWEI_NSH_BIN/);
  assert.doesNotMatch(result.calls, /curl|simctl|nsh run/);
});

test("a mismatched NSH triggers a verified download and rejects corrupt archives", (t) => {
  const { cwd, start, stub } = fixture(t);
  stub("bin/nsh", "echo 'nsh 0.0.0'");
  stub(
    "bin/curl",
    `
    while [ "$1" != -o ]; do shift; done
    echo corrupted > "$2"
  `,
  );
  const result = start("ios", "sim");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256/);
  assert.equal(existsSync(join(cwd, "target/mobile-tools", `nsh-v${nshVersion}`)), false);
});
