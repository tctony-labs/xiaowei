import { execFileSync } from "node:child_process";
import artifacts from "../../scripts/tests/bundled-worker.cjs";
import {
  assertProduction,
  runPnpm,
  rustNapiPrepared,
  withRustNapiFixtures,
} from "../../scripts/tests/rust-napi-fixtures.mjs";

execFileSync("cargo", ["test", "--locked", "-p", "xw-api"], {
  stdio: "inherit",
});

if (!rustNapiPrepared) {
  runPnpm(["--filter", "./crates/*/napi", "--workspace-concurrency=1", "run", "build:debug"]);
}
assertProduction(["rust", "agent"]);

runPnpm(["--dir", "desktop", "exec", "node", "--test", "tests/*.test.mjs"]);
runPnpm([
  "--dir",
  "desktop",
  "exec",
  "tsx",
  "--conditions=source",
  "--experimental-test-module-mocks",
  "--test",
  "tests/main/*.test.ts",
]);
artifacts.prepareBundledWorker();
runPnpm([
  "--dir",
  "desktop",
  "exec",
  "tsx",
  "--conditions=source",
  "--test",
  "tests/llm/*.test.mjs",
]);
runPnpm(["--dir", "desktop", "exec", "vitest", "run"]);
runPnpm(["--filter", "xiaowei-agent", "test:runtime"]);

// Storage, LLM and xwapi use a test-only Rust caller. Other business tests use production addons.
await withRustNapiFixtures(["rust"], () => {
  runPnpm([
    "--dir",
    "desktop",
    "exec",
    "tsx",
    "--conditions=source",
    "--test",
    "tests/rust-napi/storage.test.ts",
    "tests/rust-napi/xwapi.test.ts",
    "tests/rust-napi/llm.test.mjs",
  ]);
});
runPnpm([
  "--dir",
  "desktop",
  "exec",
  "tsx",
  "--conditions=source",
  "--test",
  "tests/rust-napi/business.test.ts",
  "tests/rust-napi/resources.test.ts",
  "tests/rust-napi/usage.test.ts",
  "tests/rust-napi/clipboard-runtime.test.ts",
  "tests/rust-napi/agent-settings.test.ts",
  "tests/rust-napi/agent-web-tools.test.cjs",
  "tests/rust-napi/agent-compaction.test.cjs",
  "tests/rust-napi/agent-recovery.test.cjs",
  "tests/rust-napi/agent-attachments.test.cjs",
]);
