import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { createInterface } from "node:readline";

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function createFixture(binary, now, businessCode, options = {}) {
  let child;
  let failed;
  let connections = 0;
  const accountMode = options.scenario === "account";
  const counts = { health: 0, refresh: 0, user: 0, wsUser: 0, login: 0, logout: 0, never: 0 };
  const sockets = new Set();
  const webSockets = new Set();
  const closed = new Map();
  for (const label of ["cancel", "close", "timeout"]) {
    closed.set(label, Promise.withResolvers());
  }

  const summary = () => ({
    counts: { ...counts },
    connections,
    openWebSockets: webSockets.size,
    failed: Boolean(failed),
  });

  const assertComplete = async () => {
    if (failed) throw new Error(`Fixture request validation failed (${failed.name})`);
    await within(
      Promise.all(Array.from(closed.values(), (waiter) => waiter.promise)),
      5000,
      "cancelled sockets remained open",
    );
    assert.deepEqual(counts, {
      health: 1,
      refresh: 2,
      user: 3,
      wsUser: 1,
      login: 1,
      logout: 1,
      never: 0,
    });
    assert.equal(webSockets.size, 0, "client WebSocket remained open");
  };

  const tokens = (index) => ({
    session_id: "fixture-session",
    access_token: `access_${index}`,
    refresh_token: `refresh_${index}`,
    access_expires_at_ms: String(
      index === 0 && options.firstAccessLifetimeMs
        ? Date.now() + options.firstAccessLifetimeMs
        : now + 7_200_000,
    ),
    refresh_expires_at_ms: String(now + 86_400_000),
  });
  const user = (updated) => ({
    user_id: "fixture-user",
    created_at_ms: "42",
    email: updated ? "updated@example.test" : "before@example.test",
  });
  const device = {
    device_id: "00000000-0000-4000-8000-000000000001",
    device_name: "fixture-device",
  };
  const server = createServer(async (request, response) => {
    try {
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      const path = request.url;
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      assert.equal(request.method, "POST");
      const reply = (data) => response.end(JSON.stringify({ code: 0, msg: "ok", data }));
      if (path === "/fixture/authenticate") {
        assert.match(request.headers.authorization, /^Bearer access_\d+$/);
        response.end(JSON.stringify({ code: "authenticated" }));
      } else if (path.endsWith("/Health/Check")) {
        assert.equal(request.headers.authorization, undefined);
        const label = path.split("/")[1];
        if (closed.has(label)) {
          response.on("close", () => closed.get(label).resolve());
          if (label !== "timeout") child?.stdin.write(`${label}\n`);
        } else if (label === "never") {
          counts.never += 1;
          reply({});
        } else if (label === "business") {
          response.end(JSON.stringify({ code: businessCode, msg: "fixture rejected" }));
        } else {
          counts.health += 1;
          reply({});
        }
      } else if (path === "/api/Auth/Refresh") {
        assert.equal(body.refresh_token ?? body.refreshToken, `refresh_${counts.refresh}`);
        counts.refresh += 1;
        reply(tokens(counts.refresh));
      } else if (path === "/api/Auth/GetCurrentUser") {
        counts.user += 1;
        if (request.headers["x-fixture-transport"] === "websocket") counts.wsUser += 1;
        reply({ user: user(true), device, session_id: "fixture-session" });
      } else if (path === "/api/Auth/Logout") {
        counts.logout += 1;
        reply({});
      } else if (path === "/api/Auth/Login") {
        counts.login += 1;
        if (accountMode && body.password.password !== " synthetic fixture password ") {
          response.end(JSON.stringify({ code: 10100, msg: "fixture rejected" }));
          return;
        }
        assert.equal(body.password.password, " synthetic fixture password ");
        reply({ authenticated: { user: user(false), device, tokens: tokens(0) } });
      } else {
        throw new Error("Unexpected fixture business route");
      }
    } catch (error) {
      failed = error;
      console.error(`[binding-fixture] request failed (${error.name})`);
      response.statusCode = 500;
      response.end(JSON.stringify({ error: "fixture validation failed" }));
      child?.kill("SIGTERM");
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const gateway = spawn(binary, [], {
    env: { XIAOWEI_AUTH_FIXTURE_TARGET: url },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const gatewayExit = once(gateway, "exit");
  const reader = createInterface({ input: gateway.stdout });
  let address;
  try {
    const [line] = await within(
      Promise.race([
        once(reader, "line"),
        gatewayExit.then(() => {
          throw new Error("Go fixture exited before becoming ready");
        }),
      ]),
      15_000,
      "Go fixture did not become ready",
    );
    address = new URL(line);
  } catch (error) {
    gateway.kill("SIGKILL");
    await gatewayExit.catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    throw error;
  } finally {
    reader.close();
  }
  server.on("upgrade", (request, downstream, head) => {
    connections += 1;
    webSockets.add(downstream);
    downstream.once("close", () => webSockets.delete(downstream));
    const upstream = connect(Number(address.port), address.hostname, () => {
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n`);
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        upstream.write(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}\r\n`);
      }
      upstream.write("\r\n");
      upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
    downstream.on("close", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
  });

  return {
    url,
    summary,
    async run(command, arguments_, env) {
      child = spawn(command, arguments_, { env, stdio: ["pipe", "inherit", "inherit"] });
      try {
        const [code, signal] = await within(once(child, "exit"), 45_000, "binding test timed out");
        assert.equal(signal, null, "binding verification crashed");
        assert.equal(code, 0, "binding verification failed");
        await assertComplete();
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      gateway.stdin.end();
      let result;
      try {
        result = await within(gatewayExit, 5000, "Go fixture did not close");
      } finally {
        if (gateway.exitCode === null && gateway.signalCode === null) {
          gateway.kill("SIGKILL");
          await gatewayExit;
        }
        await new Promise((resolve) => server.close(resolve));
      }
      const [code] = result;
      assert.equal(code, 0, "Go fixture or race detector failed");
    },
  };
}
