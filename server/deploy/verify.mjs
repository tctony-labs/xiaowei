import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const image = process.env.XIAOWEI_DEPLOY_TEST_IMAGE;
assert.ok(image, "Set XIAOWEI_DEPLOY_TEST_IMAGE to the locally built server image");
const agentImage = process.env.XIAOWEI_DEPLOY_TEST_AGENT_IMAGE;
assert.ok(agentImage, "Set XIAOWEI_DEPLOY_TEST_AGENT_IMAGE to the Rust Agent image");
const liveConfig = process.env.XIAOWEI_TEST_LLM_CONFIG;

const source = dirname(fileURLToPath(import.meta.url));
// The home directory is shared with local Docker VMs; macOS TMPDIR often is not.
const root = mkdtempSync(join(homedir(), ".xiaowei-delivery-"));
const project = `xiaowei-delivery-${randomBytes(6).toString("hex")}`;
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith("XIAOWEI_") || key.startsWith("COMPOSE_")) {
    delete env[key];
  }
}
const overridePath = join(root, "compose.override.yaml");
const composeArgs = [
  "compose",
  "--project-name",
  project,
  "--project-directory",
  root,
  "--file",
  join(root, "compose.yaml"),
];

function docker(args, options = {}) {
  return execFileSync("docker", args, {
    env,
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });
}

function compose(args, options) {
  const override = existsSync(overridePath) ? ["--file", overridePath] : [];
  return docker([...composeArgs, ...override, ...args], options);
}

function checkOverride() {
  const id = compose(["ps", "--quiet", "server"]).toString().trim();
  const container = JSON.parse(docker(["inspect", id]).toString())[0];
  assert.ok(container.Config.Env.includes("DELIVERY_TEST=active"));
}

function sql(statement) {
  return compose(
    ["exec", "-T", "db", "psql", "-U", "xiaowei", "-d", "xiaowei", "-v", "ON_ERROR_STOP=1"],
    {
      input: statement,
    },
  );
}

let address;
async function request(path, { body, token, code = 0, method = "POST" } = {}) {
  const headers = { Connection: "close", "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(`${address}${path}`, {
    method,
    headers,
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `${path}: unexpected HTTP status`);
  const result = await response.json();
  assert.equal(result.code, code, `${path}: unexpected business code`);
  return result.data;
}

function stage(message) {
  console.log(message);
}

try {
  mkdirSync(join(root, "config"), { mode: 0o700 });
  mkdirSync(join(root, "data"));
  const databasePassword = `${randomBytes(24).toString("base64url")}$#`;
  const password = "Delivery $test#pass";
  const email = "deployment-test@example.invalid";
  const escaped = databasePassword.replaceAll("$", () => "$$");
  let deployment = readFileSync(join(source, "compose.yaml"), "utf8")
    .replace(/image: .*REPLACE_WITH_PUBLISHED_DIGEST/, `image: ${image}`)
    .replace(/image: .*REPLACE_WITH_AGENT_DIGEST/, `image: ${agentImage}`)
    .replace("127.0.0.1:10001:10001", "127.0.0.1:0:10001")
    .replace('POSTGRES_PASSWORD: ""', () => `POSTGRES_PASSWORD: '${escaped}'`);
  let model;
  if (liveConfig) {
    const { load } = await import("js-yaml");
    model = load(readFileSync(liveConfig, "utf8")).llm;
    assert.ok(model, "Live test requires llm configuration");
    model.api_key = process.env[model.env_key] || model.api_key;
    assert.ok(model.api_key, "Live test requires a model key");
    delete model.env_key;
  } else {
    copyFileSync(join(source, "model-fixture.mjs"), join(root, "model-fixture.mjs"));
    deployment = deployment.replace(
      "services:\n",
      `services:
  provider:
    image: node:26-alpine
    command: ["node", "/model-fixture.mjs"]
    volumes:
      - ./model-fixture.mjs:/model-fixture.mjs:ro
`,
    );
    model = {
      api: "openai-completions",
      model_id: "fixture",
      api_key: "fixture",
      base_url: "http://provider:8080/v1",
      context_window: 8192,
      max_tokens: 256,
    };
  }
  writeFileSync(join(root, "compose.yaml"), deployment, { mode: 0o600 });
  const yaml = readFileSync(join(source, "server.example.yaml"), "utf8").replace(
    'password: ""',
    () => `password: '${databasePassword}'`,
  );
  writeFileSync(join(root, "config/server.yaml"), `${yaml}\nllm: ${JSON.stringify(model)}\n`);
  writeFileSync(
    join(root, "config/.env"),
    `XIAOWEI_BOOTSTRAP_ADMIN__EMAIL=${email}\nXIAOWEI_BOOTSTRAP_ADMIN__PASSWORD='${password}'\n`,
  );
  // The test uses a private host directory with individual read-only file mounts.
  for (const file of ["server.yaml", ".env"]) {
    chmodSync(join(root, "config", file), 0o644);
  }

  const config = JSON.parse(compose(["config", "--format", "json"]).toString());
  assert.ok(
    !config.services.db.ports?.length,
    "Production PostgreSQL must not publish a host port",
  );
  assert.equal(config.services.server.ports[0].host_ip, "127.0.0.1");
  assert.ok(!config.services.server.environment);
  assert.deepEqual(Object.keys(config.services.agent.networks), ["agent_egress"]);
  assert.equal(config.networks.agent_egress.driver, "bridge");
  assert.ok(!config.services.agent.ports?.length);
  for (const service of [config.services.server, config.services.db]) {
    assert.ok(!service.networks.agent_egress);
  }
  assert.equal(config.services.agent.volumes.length, 1);
  assert.equal(config.services.agent.volumes[0].read_only, true);
  assert.equal(config.services.agent.volumes[0].target, "/run/xiaowei");
  assert.ok(!JSON.stringify(config).includes(email));
  const checkArgs = [
    "run",
    "--rm",
    "--no-deps",
    "-T",
    "server",
    "--check-config",
    "--config",
    "/etc/xiaowei/server.yaml",
  ];
  compose(checkArgs);
  assert.equal(compose(["ps", "--all", "--quiet"]).toString().trim(), "");
  assert.ok(!existsSync(join(root, "data/postgres")), "Configuration check started the database");
  assert.throws(() => compose([...checkArgs.slice(0, -1), "/etc/xiaowei/missing.yaml"]));
  stage("Configuration check exits successfully without dependencies and rejects missing files");

  stage("Starting an isolated production Compose project");
  compose(["up", "--detach", "--wait", "--wait-timeout", "120"]);
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  await request("/api/Health/Ready");

  const serverID = compose(["ps", "--quiet", "server"]).toString().trim();
  const dbID = compose(["ps", "--quiet", "db"]).toString().trim();
  const db = JSON.parse(docker(["inspect", dbID]).toString())[0];
  assert.ok(db.Config.Env.includes(`POSTGRES_PASSWORD=${databasePassword}`));
  const inspection = JSON.parse(docker(["inspect", serverID]).toString())[0];
  assert.equal(inspection.Config.User, "65532");
  assert.ok(!inspection.Config.Env.some((pair) => pair.startsWith("XIAOWEI_")));
  assert.equal(inspection.HostConfig.ReadonlyRootfs, true);
  const deviceID = randomUUID();
  const loginBody = {
    device_id: deviceID,
    device_name: "Delivery test",
    password: { email, password },
  };
  await request("/api/Auth/Login", {
    body: { ...loginBody, password: { email, password: "wrong-password" } },
    code: 10100,
  });
  const login = await request("/api/Auth/Login", { body: loginBody });
  assert.ok(login.authenticated, "Password login did not establish a session");
  const credentials = login.authenticated;
  await request("/api/Auth/GetCurrentUser", { token: credentials.tokens.access_token });
  stage("Administrator initialization and real container login passed");

  const agentID = compose(["ps", "--quiet", "agent"]).toString().trim();
  const testArgs = ["test", "-count=1", "-run", "^TestComposeAgentReplacement$", "./cmd/server"];
  execFileSync("go", testArgs, {
    cwd: join(source, ".."),
    stdio: "inherit",
    timeout: 180_000,
    env: {
      ...env,
      XIAOWEI_DEPLOY_TEST_PROJECT: project,
      XIAOWEI_DEPLOY_TEST_ROOT: root,
      XIAOWEI_DEPLOY_TEST_ADDRESS: new URL(address).host,
      XIAOWEI_DEPLOY_TEST_TOKEN: credentials.tokens.access_token,
    },
  });
  const replacement = compose(["ps", "--quiet", "agent"]).toString().trim();
  assert.ok(replacement && replacement !== agentID);
  assert.equal(compose(["ps", "--quiet", "server"]).toString().trim(), serverID);
  assert.equal(compose(["ps", "--quiet", "db"]).toString().trim(), dbID);
  if (!liveConfig) {
    const calls = compose(["logs", "--no-color", "provider"]).toString();
    assert.equal(calls.match(/generation started/g)?.length, 2);
    assert.match(calls, /generation interrupted/);
  }
  stage("Agent replacement interrupted generation and kept the authenticated WebSocket usable");

  const invalidCheck = [
    "run",
    "--rm",
    "--no-deps",
    "-T",
    "-e",
    "XIAOWEI_AUTH__ACCESS_TOKEN_TTL=secret-invalid-duration",
    "server",
    "--check-config",
    "--config",
    "/etc/xiaowei/server.yaml",
  ];
  assert.throws(
    () => compose(invalidCheck),
    (error) => {
      const output = `${error.stdout}${error.stderr}`;
      assert.ok(output.includes("XIAOWEI_AUTH__ACCESS_TOKEN_TTL"));
      assert.ok(!output.includes("secret-invalid-duration"));
      return error.status !== 0;
    },
  );
  assert.equal(compose(["ps", "--quiet", "server"]).toString().trim(), serverID);
  await request("/api/Auth/GetCurrentUser", { token: credentials.tokens.access_token });
  stage("Failed candidate configuration leaves the old server and session running");

  writeFileSync(join(root, "config/.env"), "");
  writeFileSync(join(root, "config/server.yaml"), yaml);
  compose([
    "up",
    "--detach",
    "--no-deps",
    "--force-recreate",
    "--wait",
    "--wait-timeout",
    "120",
    "server",
  ]);
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  compose(["up", "--detach", "--no-deps", "--wait", "--wait-timeout", "60", "agent"]);
  assert.equal(compose(["ps", "--quiet", "agent"]).toString().trim(), replacement);
  compose(["exec", "-T", "agent", "/xiaowei-server-agent", "--healthcheck"]);
  const restored = await request("/api/Auth/GetCurrentUser", {
    token: credentials.tokens.access_token,
  });
  assert.ok(
    restored.user.user_id === credentials.user.user_id,
    "Container replacement changed account identity",
  );
  const refreshed = await request("/api/Auth/Refresh", {
    body: { refresh_token: credentials.tokens.refresh_token },
  });
  const retried = await request("/api/Auth/Refresh", {
    body: { refresh_token: credentials.tokens.refresh_token },
  });
  assert.equal(refreshed.refresh_token, credentials.tokens.refresh_token);
  assert.equal(retried.refresh_token, credentials.tokens.refresh_token);
  assert.notEqual(retried.access_token, refreshed.access_token);
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  await request("/api/Auth/GetCurrentUser", { token: retried.access_token });
  stage("Container replacement, persistent session and reusable refresh token passed");

  compose(["kill", "--signal", "SIGKILL", "server"]);
  const probe = ["exec", "-T", "agent", "/xiaowei-server-agent", "--healthcheck"];
  assert.throws(
    () => compose(probe),
    (error) => error.status === 1,
  );
  compose(["up", "--detach", "--no-deps", "--wait", "--wait-timeout", "60", "server"]);
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  compose(probe);
  assert.equal(compose(["ps", "--quiet", "agent"]).toString().trim(), replacement);
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  stage("Go reclaimed its stale socket and the original Agent reconnected after SIGKILL");

  compose(["stop", "db"]);
  const unavailable = await fetch(`${address}/api/Health/Ready`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(unavailable.status, 200);
  assert.ok((await unavailable.json()).code !== 0, "Database outage must fail readiness");
  assert.throws(() => compose(["exec", "-T", "server", "/xiaowei-healthcheck"]));
  compose(["up", "--detach", "--wait", "--wait-timeout", "120"]);
  await request("/api/Health/Ready");
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  stage("HTTP 200 database failure correctly fails the container readiness probe");

  const backupArgs = [join(source, "backup.sh"), root, project];
  const backupOptions = { env, timeout: 180_000, stdio: ["pipe", "pipe", "pipe"] };
  const release = `sha=isolated-test\nrun_id=isolated-test\nimage=${image}\n`;
  writeFileSync(join(root, "release.txt"), `${release}agent_image=wrong\n`);
  assert.throws(() => execFileSync("bash", backupArgs, backupOptions), /Agent image/);
  await request("/api/Health/Ready");
  writeFileSync(join(root, "release.txt"), `${release}agent_image=${agentImage}\n`);
  execFileSync("bash", backupArgs, backupOptions);
  const backupPath = join(root, "backups/latest.tar");
  const firstBackup = readFileSync(backupPath);
  const entries = execFileSync("tar", ["-tf", backupPath]).toString();
  assert.ok(!entries.includes("compose.override.yaml"));
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  assert.throws(() => execFileSync("bash", backupArgs, backupOptions));
  assert.deepEqual(
    readFileSync(backupPath),
    firstBackup,
    "Retry overwrote the pending rollback point",
  );

  compose(["up", "--detach", "--no-deps", "--wait", "--wait-timeout", "120", "server"]);
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  rmSync(join(root, "backups/upgrade-pending"));

  // A conflicting override must fail validation before backup stops the server.
  writeFileSync(overridePath, "services:\n  agent:\n    image: invalid:override\n", {
    mode: 0o600,
  });
  assert.throws(() => execFileSync("bash", backupArgs, backupOptions), /Agent image/);
  await request("/api/Health/Ready");
  const override = "services:\n  server:\n    environment:\n      DELIVERY_TEST: active\n";
  writeFileSync(overridePath, override);
  compose(checkArgs);

  // Inject a pg_dump failure to verify preservation and automatic old-service recovery.
  const faultBin = join(root, "fault-bin");
  mkdirSync(faultBin);
  const dockerPath = execFileSync("which", ["docker"], { env }).toString().trim();
  const quotedDocker = `'${dockerPath.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    join(faultBin, "docker"),
    [
      "#!/bin/sh",
      'case "$*" in *"exec pg_dump"*) exit 91 ;; esac',
      `exec ${quotedDocker} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  assert.throws(
    () =>
      execFileSync("bash", backupArgs, {
        ...backupOptions,
        env: { ...env, PATH: `${faultBin}:${env.PATH}` },
      }),
    (error) => {
      assert.equal(error.status, 91);
      assert.ok(error.stderr.toString().includes("restarting the old server"));
      return true;
    },
  );
  assert.deepEqual(
    readFileSync(backupPath),
    firstBackup,
    "Failed backup replaced the previous backup",
  );
  assert.ok(!existsSync(join(root, "backups/upgrade-pending")));
  checkOverride();
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  stage("Backup failure preserves the previous snapshot and restores the old service");

  execFileSync("bash", backupArgs, backupOptions);
  assert.deepEqual(readdirSync(join(root, "backups")).sort(), ["latest.tar", "upgrade-pending"]);
  const restoredDir = join(root, "rollback");
  mkdirSync(restoredDir, { mode: 0o700 });
  execFileSync("tar", ["-xpf", backupPath, "-C", restoredDir]);
  assert.equal(readFileSync(join(restoredDir, "compose.override.yaml"), "utf8"), override);
  assert.equal(statSync(join(restoredDir, "compose.override.yaml")).mode & 0o777, 0o600);
  assert.deepEqual(
    readFileSync(join(restoredDir, "config/.env")),
    readFileSync(join(root, "config/.env")),
  );
  assert.deepEqual(
    readFileSync(join(restoredDir, "compose.yaml")),
    readFileSync(join(root, "compose.yaml")),
  );
  assert.deepEqual(
    readFileSync(join(restoredDir, "release.txt")),
    readFileSync(join(root, "release.txt")),
  );
  sql(
    "CREATE TABLE failed_migration_marker (id integer); TRUNCATE users CASCADE; DELETE FROM admin_bootstrap;\n",
  );
  // Recreate the database: pg_restore --clean alone leaves objects introduced by the failed version.
  compose(["exec", "-T", "db", "dropdb", "-U", "xiaowei", "--force", "xiaowei"]);
  compose(["exec", "-T", "db", "createdb", "-U", "xiaowei", "--owner", "xiaowei", "xiaowei"]);
  compose(["exec", "-T", "db", "pg_restore", "-U", "xiaowei", "-d", "xiaowei", "--exit-on-error"], {
    input: readFileSync(join(restoredDir, "database.dump")),
  });
  assert.match(
    sql("SELECT to_regclass('public.failed_migration_marker') IS NULL;\n").toString(),
    /\n t\s*\n/,
  );
  copyFileSync(join(restoredDir, "compose.yaml"), join(root, "compose.yaml"));
  renameSync(overridePath, join(restoredDir, "replaced-override.yaml"));
  copyFileSync(join(restoredDir, "compose.override.yaml"), overridePath);
  renameSync(join(root, "config"), join(restoredDir, "replaced-config"));
  execFileSync("cp", ["-pR", join(restoredDir, "config"), join(root, "config")]);
  assert.equal(statSync(join(root, "config/server.yaml")).mode & 0o777, 0o644);
  assert.equal(statSync(join(root, "config/.env")).mode & 0o777, 0o644);
  copyFileSync(join(restoredDir, "release.txt"), join(root, "release.txt"));
  compose(["up", "--detach", "--no-deps", "--wait", "--wait-timeout", "120", "server"]);
  checkOverride();
  address = `http://${compose(["port", "server", "10001"]).toString().trim()}`;
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token });
  await request("/api/Auth/Logout", { token: refreshed.access_token, method: "POST" });
  await request("/api/Auth/GetCurrentUser", { token: refreshed.access_token, code: 10002 });
  rmSync(join(root, "backups/upgrade-pending"));
  stage(
    "Single rollback snapshot restores configuration, database, accounts and sessions; logout passed",
  );

  const logs = compose(["logs", "--no-color", "server"]).toString();
  for (const secret of [
    databasePassword,
    password,
    email,
    refreshed.access_token,
    refreshed.refresh_token,
  ]) {
    assert.ok(!logs.includes(secret), "Deployment logs contain a secret");
  }
  stage("Production Compose acceptance passed");
} finally {
  try {
    compose(["down", "--volumes", "--remove-orphans"]);
    // PostgreSQL owns this isolated bind directory; remove it through the same container user boundary.
    docker([
      "run",
      "--rm",
      "--volume",
      `${join(root, "data")}:/cleanup`,
      "--entrypoint",
      "sh",
      "postgres:17.9-bookworm",
      "-c",
      "rm -rf /cleanup/postgres",
    ]);
    rmSync(root, { recursive: true, force: true });
  } catch {
    console.error(
      `Could not fully clean the isolated deployment project ${project}; files: ${root}`,
    );
    process.exitCode = 1;
  }
}
