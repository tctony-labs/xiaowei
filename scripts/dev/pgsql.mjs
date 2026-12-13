import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stopProcessGroup } from "./dev-process.mjs";

const workspace = fileURLToPath(new URL("../../", import.meta.url));
// Preserve the shared container and volume created by earlier development releases.
const container = "xiaowei-dev-db-1";
const volume = "xiaowei-dev_postgres_data";
const filter = ["--all", "--filter", `name=^/${container}$`];

async function runCommand(command, args, { cwd, signal }) {
  signal?.throwIfAborted();
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  let failure;
  child.on("error", (error) => {
    failure = error;
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let cleanup;
  const abort = () => {
    cleanup = stopProcessGroup(child, closed);
    cleanup.catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const code = await closed;
    await cleanup;
    signal?.throwIfAborted();
    if (failure) throw new Error(`无法运行 ${command}，请检查是否安装。`);
    if (code !== 0) throw new Error("PostgreSQL 操作失败，请检查 Docker 输出与配置。");
    return output.trim();
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export async function start({
  root = workspace,
  run = runCommand,
  print = console.log,
  signal,
} = {}) {
  const docker = (args) => run("docker", args, { cwd: root, signal });
  print("启动共享 PostgreSQL，等待就绪……");
  const state = await docker(["ps", ...filter, "--format", "{{.State}}"]);
  if (!state) {
    await docker([
      "run",
      "--detach",
      "--name",
      container,
      "--restart",
      "unless-stopped",
      "--publish",
      "127.0.0.1:5432:5432",
      "--volume",
      `${volume}:/var/lib/postgresql/data`,
      "--env",
      "POSTGRES_DB=xiaowei",
      "--env",
      "POSTGRES_USER=xiaowei",
      "--env",
      "POSTGRES_PASSWORD=password",
      "--health-cmd",
      'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
      "--health-interval",
      "2s",
      "--health-timeout",
      "5s",
      "--health-retries",
      "15",
      "postgres:17.9-bookworm",
    ]);
  } else if (state !== "running") {
    await docker(["start", container]);
  }
  const deadline = Date.now() + 60_000;
  do {
    const health = await docker(["inspect", "--format", "{{.State.Health.Status}}", container]);
    if (health === "healthy") {
      print("共享 PostgreSQL 已就绪。");
      return;
    }
    if (health !== "starting") break;
    await delay(1000, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error("共享 PostgreSQL 未就绪，请检查容器健康状态。");
}

export async function stop({
  root = workspace,
  run = runCommand,
  print = console.log,
  signal,
} = {}) {
  const id = await run("docker", ["ps", ...filter, "--quiet"], { cwd: root, signal });
  if (!id) return;
  print("停止共享 PostgreSQL（影响所有工作区），保留容器与数据卷……");
  await run("docker", ["stop", container], { cwd: root, signal });
  print("共享 PostgreSQL 已停止，数据保留。");
}

export async function restart(options = {}) {
  await stop(options);
  await start(options);
}

export async function status({
  root = workspace,
  run = runCommand,
  signal,
  print = console.log,
} = {}) {
  print(await run("docker", ["ps", ...filter], { cwd: root, signal }));
}

if (import.meta.main) {
  const commands = { start, stop, restart, status };
  const name = process.argv[2];
  if (process.argv.length !== 3 || !Object.hasOwn(commands, name ?? "")) {
    console.error("用法：just db <start|stop|restart|status>");
    process.exitCode = 1;
  } else {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
    try {
      await commands[name]({ signal: cancellation.signal });
    } catch (error) {
      console.error(cancellation.signal.aborted ? "PostgreSQL 操作已取消。" : error.message);
      process.exitCode = 1;
    } finally {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    }
  }
}
