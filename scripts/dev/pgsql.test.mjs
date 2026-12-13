import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { restart, start } from "./pgsql.mjs";

function configuration(context) {
  const root = mkdtempSync(join(tmpdir(), "xiaowei-db-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("PostgreSQL uses Docker directly without any application config", async (context) => {
  const root = configuration(context);
  for (const state of ["", "running", "exited"]) {
    const calls = [];
    const run = async (command, args, { cwd }) => {
      assert.equal(command, "docker");
      assert.equal(cwd, root);
      calls.push(args);
      return args[0] === "ps" ? state : "healthy";
    };
    await start({ root, run, print: () => {} });
    const middle = state === "running" ? [] : [state ? "start" : "run"];
    assert.deepEqual(
      calls.map(([cmd]) => cmd),
      ["ps", ...middle, "inspect"],
    );
    if (!state) {
      assert.ok(calls[1].includes("xiaowei-dev_postgres_data:/var/lib/postgresql/data"));
      assert.ok(calls[1].includes("127.0.0.1:5432:5432"));
      assert.ok(calls[1].includes("POSTGRES_PASSWORD=password"));
    }
  }
  assert.equal(existsSync(join(root, "server")), false);
});

test("unhealthy database fails and a failed stop prevents restart", async () => {
  const run = async (_, [cmd]) => {
    if (cmd === "stop") throw new Error("stop failed");
    return cmd === "ps" ? "running" : "unhealthy";
  };
  const options = { run, print: () => {} };
  await assert.rejects(start(options), /未就绪/);
  await assert.rejects(restart(options), /stop failed/);
});

test("just db forwards all lifecycle commands and propagates failures", (context) => {
  const root = configuration(context);
  const scriptDirectory = join(root, "scripts/dev");
  mkdirSync(scriptDirectory, { recursive: true });
  for (const name of ["pgsql.mjs", "dev-process.mjs"]) {
    copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scriptDirectory, name));
  }
  copyFileSync(fileURLToPath(new URL("../../justfile", import.meta.url)), join(root, "justfile"));
  const log = join(root, "docker-arguments.jsonl");
  writeFileSync(
    join(root, "docker"),
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';

appendFileSync(process.env.DB_TEST_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(process.argv[2] === "ps" ? "running" : "healthy");
process.exit(Number(process.env.DB_TEST_EXIT || 0));
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${root}${delimiter}${process.env.PATH}`,
    DB_TEST_LOG: log,
  };
  for (const command of ["start", "stop", "restart", "status"]) {
    const result = spawnSync("just", ["db", command], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(existsSync(join(root, "server/config/.env")), false);
  assert.equal(existsSync(join(root, "server/config/server.yaml")), false);
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    calls.map((args) => args[0]),
    ["ps", "inspect", "ps", "stop", "ps", "stop", "ps", "inspect", "ps"],
  );
  const failed = spawnSync("just", ["db", "start"], {
    cwd: root,
    env: { ...env, DB_TEST_EXIT: "1" },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /PostgreSQL 操作失败/);
  for (const args of [[], ["unknown"], ["status", "unexpected"]]) {
    const result = spawnSync("just", ["db", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /用法：just db/);
  }
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 10);
});
