import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runMobileDevelopment } from "../mobile/dev.mjs";

function terminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (raw) => {
    input.isRaw = raw;
  };
  const signals = new EventEmitter();
  const children = [];
  const options = {
    input,
    signals,
    print() {},
    spawnProcess(program, args) {
      const child = new EventEmitter();
      child.kill = (signal) => child.emit("kill", signal);
      children.push({ program, args, child });
      return child;
    },
  };
  return { input, signals, children, options };
}

test("r waits for the previous host to close and launches the same device once", async () => {
  const { input, children, options } = terminal();
  const args = ["run", ".", "--target", "android", "--device", "emulator-5554"];
  const done = runMobileDevelopment((run) => run("nsh", args), options);
  const first = children[0].child;
  const killed = once(first, "kill");
  input.write("rr");
  assert.deepEqual(await killed, ["SIGINT"]);
  assert.equal(children.length, 1);
  first.emit("close", null, "SIGINT");
  await setImmediate();
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].args, args);

  const second = children[1].child;
  const stopped = once(second, "kill");
  input.write("\u0003");
  await stopped;
  second.emit("close", null, "SIGINT");
  await done;
  assert.equal(input.isRaw, false);
  assert.equal(children.length, 2);
});

test("r retries a failed build and can relaunch a finished phone installation", async () => {
  const { input, signals, children, options } = terminal();
  const done = runMobileDevelopment(async (run) => {
    await run("nsh", ["package"]);
    await run("xcrun", ["install"]);
  }, options);
  children[0].child.emit("close", 1);
  await setImmediate();
  input.write("r");
  await setImmediate();
  children[1].child.emit("close", 0);
  await setImmediate();
  children[2].child.emit("close", 0);
  await setImmediate();
  input.write("r");
  await setImmediate();
  assert.deepEqual(
    children.map(({ program }) => program),
    ["nsh", "nsh", "xcrun", "nsh"],
  );
  signals.emit("SIGHUP");
  children[3].child.emit("close", null, "SIGINT");
  await done;
  assert.equal(children.length, 4);
  assert.equal(input.isRaw, false);
});

test("noninteractive installation exits without waiting for a key", async () => {
  const { input, options } = terminal();
  input.isTTY = false;
  await runMobileDevelopment(async () => {}, options);
  await assert.rejects(
    runMobileDevelopment(async () => {
      throw new Error("build failed");
    }, options),
    /build failed/,
  );
});
