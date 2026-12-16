import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { createFixture } from "../../crates/xiaowei-mobile/ffi/scripts/binding-fixture.mjs";
import { androidTools, mobile, nshCommand, root } from "../../scripts/mobile/toolchain.mjs";

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    device: { type: "string" },
  },
});
const { target, device } = values;
assert.ok(["ios", "android"].includes(target) && device, "Use --target ios|android --device <id>");

function run(program, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${program} exited with ${code}`));
    });
  });
}

const directory = join(root, "target/mobile-account", target);
const app = join(directory, "app");
const fixtureBinary = join(directory, "go-fixture");
mkdirSync(app, { recursive: true });
const modules = join(app, "node_modules");
if (!existsSync(modules)) symlinkSync(join(mobile, "node_modules"), modules, "dir");
await run("go", ["build", "-race", "-o", fixtureBinary, "./internal/httpapi/ws/testfixture"], {
  cwd: join(root, "server"),
});

const config = JSON.parse(readFileSync(join(mobile, "nsh.json"), "utf8"));
config.name = "XiaoWei Account Test";
config.id = "com.tctony.xiaowei.nsh.fixture";
delete config.rust;
config.dependencies = {
  "xiaowei-mobile-nsh": {
    path: relative(app, join(mobile, "rust")),
    features: ["fixture"],
  },
};
if (target === "android") {
  config.android.usesCleartextTraffic = true;
}
writeFileSync(join(app, "nsh.json"), JSON.stringify(config, null, 2));
for (const name of ["App.tsx", "tsconfig.json", "package.json"]) {
  copyFileSync(join(mobile, name), join(app, name));
}
for (const name of ["src", "assets"]) {
  cpSync(join(mobile, name), join(app, name), { recursive: true });
}
copyFileSync(join(mobile, "tests/account-flow.tsx"), join(app, "App.test.tsx"));
mkdirSync(join(app, "tests"), { recursive: true });
copyFileSync(join(mobile, "tests/ChatFixture.tsx"), join(app, "tests/ChatFixture.tsx"));
copyFileSync(join(mobile, "tests/chat-flow.tsx"), join(app, "Chat.test.tsx"));

const tools = target === "android" ? androidTools() : undefined;
const fixture = await createFixture(fixtureBinary, Date.now(), 10008, {
  scenario: "account",
  firstAccessLifetimeMs: 60_000,
});
const otherServer = await createFixture(fixtureBinary, Date.now(), 10008, { scenario: "account" });
const ports = [fixture, otherServer].map(({ url }) => `tcp:${new URL(url).port}`);
try {
  if (tools) {
    for (const port of ports) {
      await run(tools.adb, ["-s", device, "reverse", port, port]);
    }
  }
  // NSH 0.10 can skip Cargo even when the fixture URLs read by option_env! change.
  // Let Cargo check them on each run while keeping its incremental build artifacts.
  rmSync(join(app, ".nsh/rust/.built"), { recursive: true, force: true });
  await run(nshCommand(), ["test", ".", "--target", target, "--device", device], {
    cwd: app,
    env: {
      ...(tools?.env ?? process.env),
      XIAOWEI_NSH_FIXTURE_SERVER: otherServer.url,
      XIAOWEI_NSH_FIXTURE_LOCAL_SERVER: fixture.url,
    },
  });
  const other = otherServer.summary();
  assert.equal(other.failed, false);
  assert.equal(other.connections, 0);
  assert.ok(Object.values(other.counts).every((count) => count === 0));
  const summary = fixture.summary();
  assert.equal(summary.failed, false);
  assert.equal(summary.counts.login, 2);
  assert.ok(summary.counts.refresh >= 1, "Expected credential rotation");
  assert.equal(summary.counts.logout, 1);
  assert.ok(summary.connections >= 2, "Expected authenticated sockets for login and restore");
  writeFileSync(join(directory, "result.json"), JSON.stringify(summary, null, 2));
} finally {
  await otherServer.close();
  await fixture.close();
  if (tools) {
    for (const port of ports) {
      await run(tools.adb, ["-s", device, "reverse", "--remove", port]);
    }
  }
}
