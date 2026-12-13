import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const temp = mkdtempSync(join(tmpdir(), "contracts-codec-"));
const tsx = join(root, "contracts/out/proto-desktop-ts/node_modules/.bin/tsx");
const run = (cmd, args, cwd = root) => {
  console.log(`[contracts] Running ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", timeout: 10 * 60_000, killSignal: "SIGKILL" });
};

try {
  run("node", ["--test", "contracts/tests/proto-selection.test.mjs"]);
  run(tsx, [
    "--test",
    "contracts/out/proto-desktop-ts/test/codec-process.test.ts",
    "contracts/out/proto-desktop-ts/test/server-api.test.ts",
  ]);
  run("cargo", ["build", "--locked", "-p", "xw-contracts-codegen", "--example", "codec"]);
  run(
    "go",
    ["build", "-mod=readonly", "-o", join(temp, "codec-go"), "./cmd/codec"],
    join(root, "contracts/out/proto-server-go"),
  );
  const swiftBuild = join(root, "target/contracts-swift-codec");
  const swiftArgs = ["--package-path", "contracts/tests/swift", "--scratch-path", swiftBuild];
  run("swift", ["build", ...swiftArgs, "--product", "ContractCodec"]);
  const swiftBin = execFileSync("swift", ["build", ...swiftArgs, "--show-bin-path"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
  console.log("[contracts] Resolving Cargo target directory");
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--no-deps", "--format-version=1"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    }),
  );
  run(tsx, [
    "contracts/out/proto-desktop-ts/test/codec.ts",
    join(metadata.target_directory, "debug/examples/codec"),
    join(temp, "codec-go"),
    join(swiftBin, "ContractCodec"),
  ]);

  const gatewayGo = join(root, "contracts/out/proto-gateway-go");
  const gatewayTs = join(root, "contracts/out/proto-gateway-ts");
  const gatewayBin = join(temp, "gateway-go");
  run("go", ["test", "-mod=readonly", "-count=1", "./..."], gatewayGo);
  run("go", ["build", "-mod=readonly", "-o", gatewayBin, "./cmd/codec"], gatewayGo);
  run("cargo", ["build", "--locked", "-p", "proto-gateway-rs", "--example", "gateway_codec"]);
  run(join(gatewayTs, "node_modules/.bin/tsx"), [
    join(gatewayTs, "test/codec.ts"),
    join(metadata.target_directory, "debug/examples/gateway_codec"),
    gatewayBin,
  ]);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
