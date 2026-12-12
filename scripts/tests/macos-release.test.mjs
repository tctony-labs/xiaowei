import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import moduleApi, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { rgVersion } from "../embedded-rg.mjs";
import {
  checkRelease,
  deriveUpdatePublicKey,
  verifyUpdateKeyPair,
} from "../release/check-release.mjs";
import { generateAppcast } from "../release/generate-appcast.mjs";
import { localUpdateOrigin, localUpdateTag } from "../release/local-update-config.mjs";
import { createLocalUpdateServer } from "../release/local-update-server.mjs";
import { packageMac } from "../release/package-mac.mjs";
import { readReleaseNotes } from "../release/release-notes.mjs";
import {
  notarizeApp,
  notarizeDmg,
  signingConfiguration,
  verifySigningDetails,
} from "../release/signing.mjs";
import {
  feedUrl,
  publicKey,
  releaseVersion,
  sparkleDigest,
  verifySignedAppcast,
  verifyUpdateArchive,
} from "../release/sparkle.mjs";

const { version } = JSON.parse(
  readFileSync(new URL("../../desktop/package.json", import.meta.url), "utf8"),
);

const inspectSkill = readFileSync(
  new URL("../../desktop/inspect/skills/xiaowei-inspect/SKILL.md", import.meta.url),
  "utf8",
);

function mockNotarization(
  t,
  staplerResult,
  submission = { status: 0, stdout: '{"status":"Accepted","id":"test"}' },
  commandResult = () => ({ status: 0 }),
) {
  const calls = [];
  t.mock.method(childProcess, "spawnSync", (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "notarytool") return submission;
    if (args[0] === "stapler") return staplerResult(args[1], args[2]);
    return commandResult(command, args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const waits = t.mock.method(Atomics, "wait", () => "timed-out");
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  return { calls, waits, warnings };
}

function mockPackaging(t, submission, staplerResult = () => ({ status: 0 }), commandResult) {
  const env = {
    CSC_LINK: "test-certificate",
    CSC_KEY_PASSWORD: "test-password",
    CSC_NAME: "Developer ID Application: Test (ABCDEFGHIJ)",
    APPLE_TEAM_ID: "ABCDEFGHIJ",
    APPLE_ID: "test@example.test",
    APPLE_APP_SPECIFIC_PASSWORD: "test-password",
    SPARKLE_ED_PUBLIC_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const info = {
    CFBundleIdentifier: "com.tctony.xiaowei",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    SUFeedURL: feedUrl,
    SUPublicEDKey: env.SPARKLE_ED_PUBLIC_KEY,
    SURequireSignedFeed: "true",
    SUVerifyUpdateBeforeExtraction: "true",
  };
  const result = mockNotarization(t, staplerResult, submission, (command, args) => {
    const override = commandResult?.(command, args);
    if (override) return override;
    if (command === "cargo") {
      return {
        status: 0,
        stdout: JSON.stringify({
          target: { name: "xiaowei-inspect" },
          executable: "/build/target/release/xiaowei-inspect",
        }),
      };
    }
    if (command.endsWith("/bin/xiaowei-inspect")) {
      if (args[0] === "skill") {
        return { status: 0, stdout: inspectSkill };
      }
      return { status: 0, stdout: "xiaowei-inspect 0.1.0 (protocol 1)" };
    }
    if (command.endsWith("/bin/rg")) {
      return { status: 0, stdout: `ripgrep ${rgVersion} (rev test)\n` };
    }
    if (command.endsWith("PlistBuddy"))
      return { status: 0, stdout: info[args[1].slice("Print :".length)] };
    if (command === "otool") return { status: 0, stdout: "" };
    if (command === "codesign" && args.includes("--display")) {
      return {
        status: 0,
        stderr: [
          "TeamIdentifier=ABCDEFGHIJ",
          "Authority=Developer ID Application: Test (ABCDEFGHIJ)",
          "CodeDirectory flags=0x10000",
          "Timestamp=Oct 23, 2026 at 10:00:00 AM",
        ].join("\n"),
      };
    }
    return { status: 0 };
  });
  const read = fs.readFileSync;
  const exists = fs.existsSync;
  t.mock.method(fs, "readFileSync", (path, ...args) =>
    String(path).endsWith(".verified") ? sparkleDigest : read(path, ...args),
  );
  t.mock.method(fs, "existsSync", (path) => String(path).endsWith(".verified") || exists(path));
  t.mock.method(moduleApi, "createRequire", () => () => ({ SparkleUpdater() {} }));
  syncBuiltinESMExports();
  return result;
}

const macOnly = { skip: process.platform !== "darwin" || process.arch !== "arm64" };

test(
  "full signed packaging submits only the DMG and archives the app after both tickets",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t);
    const result = packageMac({ signed: true, build: false });

    assert.ok(
      calls.some(
        (call) =>
          call[0] === "codesign" &&
          call.includes("--display") &&
          call.at(-1).endsWith("/Squirrel.framework/Versions/A/Resources/ShipIt"),
      ),
    );
    const submissions = calls.filter((call) => call[1] === "notarytool");
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0][3], result.dmg);
    const builders = calls.filter((call) => call.includes("electron-builder"));
    assert.ok(calls.some((call) => call[1]?.endsWith("/embedded-rg.mjs")));
    assert.ok(calls.some((call) => call[0].endsWith("/bin/rg") && call[1] === "--version"));
    assert.equal(builders.length, 2);
    assert.ok(builders[0].includes("--dir"));
    assert.equal(builders[1][builders[1].indexOf("--mac") + 1], "dmg");
    assert.equal(builders[1][builders[1].indexOf("--prepackaged") + 1], result.app);
    assert.ok(calls.indexOf(builders[1]) < calls.indexOf(submissions[0]));
    const staples = calls.filter((call) => call[1] === "stapler" && call[2] === "staple");
    assert.deepEqual(
      staples.map((call) => call[3]),
      [result.dmg, result.app],
    );
    assert.deepEqual(calls.at(-2), [
      "ditto",
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      result.app,
      result.archive,
    ]);
    assert.match(calls.at(-1)[1], /\/debug-symbols\.mjs$/);
    assert.equal(calls.at(-1)[2], result.app);
  },
);

test("signed packaging rejects ad-hoc ShipIt before creating the DMG", macOnly, (t) => {
  const { calls } = mockPackaging(t, undefined, undefined, (command, args) => {
    if (
      command === "codesign" &&
      args.includes("--display") &&
      args.at(-1).endsWith("/Squirrel.framework/Versions/A/Resources/ShipIt")
    ) {
      return { status: 0, stderr: "Signature=adhoc\nTeamIdentifier=not set" };
    }
  });

  assert.throws(
    () => packageMac({ signed: true, build: false }),
    /Developer ID Application.*Squirrel\.framework\/Versions\/A\/Resources\/ShipIt/,
  );
  assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
  assert.ok(!calls.some((call) => call[1] === "notarytool" || call[0] === "ditto"));
});

test("signed packaging rejects an ad-hoc inspect CLI before distribution", macOnly, (t) => {
  const { calls } = mockPackaging(t, undefined, undefined, (command, args) => {
    if (
      command === "codesign" &&
      args.includes("--display") &&
      args.at(-1).endsWith("/bin/xiaowei-inspect")
    ) {
      return { status: 0, stderr: "Signature=adhoc\nTeamIdentifier=not set" };
    }
  });
  assert.throws(
    () => packageMac({ signed: true, build: false }),
    /Developer ID Application.*bin\/xiaowei-inspect/,
  );
  assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
  assert.ok(!calls.some((call) => call[1] === "notarytool" || call[0] === "ditto"));
});

test("packaging refuses a missing Cargo CLI artifact before invoking builder", macOnly, (t) => {
  const { calls } = mockPackaging(t, undefined, undefined, (command) => {
    if (command === "cargo") return { status: 0, stdout: '{"reason":"build-finished"}' };
  });
  assert.throws(() => packageMac({ build: false }), /did not report the inspect CLI/);
  assert.ok(!calls.some((call) => call.includes("electron-builder")));
});

for (const [problem, stdout] of [
  ["missing skill", "Unexpected output"],
  ["missing description", "---\nname: xiaowei-inspect\n---\n# XiaoWei Inspect\n"],
  ["missing closing delimiter", inspectSkill.replace("\n---\n", "\n")],
  ["missing body", `${inspectSkill.split("\n---\n")[0]}\n---\n`],
]) {
  test(`packaging rejects inspect CLI with ${problem} before distribution`, macOnly, (t) => {
    const { calls } = mockPackaging(t, undefined, undefined, (command, args) => {
      if (command.endsWith("/bin/xiaowei-inspect") && args[0] === "skill") {
        return { status: 0, stdout };
      }
    });
    assert.throws(
      () => packageMac({ signed: true, build: false }),
      /Packaged inspect CLI failed embedded skill acceptance/,
    );
    assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
    assert.ok(!calls.some((call) => call[1] === "notarytool" || call[0] === "ditto"));
  });
}

test("ZIP staging reuses the inspected CLI without rebuilding it", macOnly, (t) => {
  const { calls } = mockPackaging(t);
  packageMac({ signed: true, build: false, stage: "zip" });
  assert.ok(calls.some((call) => call[0].endsWith("/bin/xiaowei-inspect")));
  assert.ok(!calls.some((call) => call[0] === "cargo" || call.includes("electron-builder")));
});

test(
  "CI stages submit once and the ZIP stage needs no signing or notarization secrets",
  macOnly,
  (t) => {
    const workflow = readFileSync(
      new URL("../../.github/workflows/macos-release.yml", import.meta.url),
      "utf8",
    );
    const stages = [
      ...workflow.matchAll(/packageMac\(\{ signed: true, build: false, stage: "([a-z]+)" \}\)/g),
    ];
    const desktopBuild = workflow.indexOf("run: pnpm --dir desktop build");
    assert.ok(desktopBuild > workflow.indexOf("run: node scripts/release/test-prebuilt.mjs"));
    assert.ok(desktopBuild < stages[0].index);
    assert.deepEqual(
      stages.map((match) => match[1]),
      ["app", "dmg", "notarize", "zip"],
    );
    const { calls } = mockPackaging(t);
    for (const [, stage] of stages) {
      if (stage === "notarize") {
        delete process.env.CSC_LINK;
        delete process.env.CSC_KEY_PASSWORD;
      }
      if (stage === "zip") delete process.env.APPLE_APP_SPECIFIC_PASSWORD;
      packageMac({ signed: true, build: false, stage });
    }
    assert.equal(calls.filter((call) => call[1] === "notarytool").length, 1);
    assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 2);
    assert.equal(calls.at(-2)[0], "ditto");
    assert.match(calls.at(-1)[1], /\/debug-symbols\.mjs$/);
  },
);

test(
  "rejected DMG notarization prevents ZIP creation in the full release entry point",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t, { status: 0, stdout: '{"status":"Invalid"}' });

    assert.throws(
      () => packageMac({ signed: true, build: false }),
      /DMG notarization failed: Invalid/,
    );
    assert.equal(calls.filter((call) => call[1] === "notarytool").length, 1);
    assert.equal(
      calls.some((call) => call[0] === "ditto" || call[1] === "stapler"),
      false,
    );
  },
);

test(
  "a standalone signed ZIP stage rejects a missing app ticket before creating an archive",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t, undefined, () => ({ status: 66 }));

    assert.throws(
      () => packageMac({ signed: true, build: false, stage: "zip" }),
      /stapler validate failed/,
    );
    assert.equal(
      calls.some((call) => call[0] === "ditto" || call.includes("electron-builder")),
      false,
    );
  },
);

test(
  "failure to staple the nested app prevents the final ZIP without resubmitting",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t, undefined, (_action, path) => ({
      status: path.endsWith(".app") ? 65 : 0,
    }));

    assert.throws(
      () => packageMac({ signed: true, build: false }),
      /stapler staple failed with status 65/,
    );
    assert.equal(calls.filter((call) => call[1] === "notarytool").length, 1);
    assert.equal(
      calls.some((call) => call[0] === "ditto"),
      false,
    );
  },
);

test(
  "signed directory-only packaging submits the app once without producing a DMG",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t);
    const result = packageMac({ signed: true, build: false, directoryOnly: true });

    const submissions = calls.filter((call) => call[1] === "notarytool");
    assert.equal(submissions.length, 1);
    assert.ok(submissions[0][3].endsWith("/app.zip"));
    assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
    assert.equal(
      calls.some((call) => call.includes(result.dmg)),
      false,
    );
  },
);

test("app notarization submits a temporary ZIP before stapling and Gatekeeper assessment", (t) => {
  const { calls } = mockNotarization(t, () => ({ status: 0 }));
  const app = "/tmp/Test App.app";

  notarizeApp(app, {});

  const archive = calls[0].at(-1);
  assert.deepEqual(calls[0], [
    "ditto",
    "-c",
    "-k",
    "--sequesterRsrc",
    "--keepParent",
    app,
    archive,
  ]);
  assert.deepEqual(calls[1].slice(0, 4), ["xcrun", "notarytool", "submit", archive]);
  assert.deepEqual(calls.slice(2), [
    ["xcrun", "stapler", "staple", app],
    ["xcrun", "stapler", "validate", app],
    ["spctl", "--assess", "--type", "execute", "--verbose=2", app],
  ]);
  assert.equal(existsSync(dirname(archive)), false);
});

test("rejected app notarization stops before stapling and cleans the temporary ZIP", (t) => {
  const { calls } = mockNotarization(t, () => assert.fail("must not staple a rejected app"), {
    status: 0,
    stdout: '{"status":"Invalid","id":"test"}',
  });

  assert.throws(() => notarizeApp("/tmp/Test.app", {}), /App notarization failed: Invalid/);

  assert.equal(calls.length, 2);
  assert.equal(existsSync(dirname(calls[0].at(-1))), false);
});

test("failed DMG notarization stops before stapling", (t) => {
  const { calls } = mockNotarization(
    t,
    () => assert.fail("must not staple after a failed submission"),
    {
      status: 1,
      stdout: "",
    },
  );

  assert.throws(
    () => notarizeDmg("/tmp/Test.dmg", "/tmp/Test.app", {}),
    /DMG notarization command failed/,
  );
  assert.equal(calls.length, 1);
});

test("DMG ticket operations recover from CloudKit errors before Gatekeeper assessment", (t) => {
  const attempts = { staple: 0, validate: 0 };
  const { calls, waits, warnings } = mockNotarization(t, (action) => {
    attempts[action] += 1;
    return { status: attempts[action] === 1 ? 68 : 0 };
  });

  notarizeDmg("/tmp/Test App.dmg", "/tmp/Test App.app", {});

  assert.deepEqual(attempts, { staple: 3, validate: 3 });
  assert.deepEqual(
    waits.mock.calls.map((call) => call.arguments[3]),
    [5000, 5000],
  );
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(calls.filter((call) => call[1] === "notarytool").length, 1);
  assert.equal(calls.at(-1)[0], "spctl");
});

test("persistent CloudKit errors exhaust bounded backoff and prevent Gatekeeper assessment", (t) => {
  const { calls, waits } = mockNotarization(t, () => ({ status: 68 }));

  assert.throws(
    () => notarizeDmg("/tmp/Test.dmg", "/tmp/Test.app", {}),
    /stapler staple failed with status 68/,
  );

  assert.equal(calls.filter((call) => call[1] === "stapler").length, 4);
  assert.deepEqual(
    waits.mock.calls.map((call) => call.arguments[3]),
    [5000, 10000, 20000],
  );
  assert.equal(
    calls.some((call) => call[0] === "spctl"),
    false,
  );
});

test("stapler rejects non-CloudKit failures without retrying", (t) => {
  const { calls, waits } = mockNotarization(t, () => ({ status: 65 }));

  assert.throws(
    () => notarizeDmg("/tmp/Test.dmg", "/tmp/Test.app", {}),
    /stapler staple failed with status 65/,
  );

  assert.equal(calls.filter((call) => call[1] === "stapler").length, 1);
  assert.equal(waits.mock.callCount(), 0);
  assert.equal(
    calls.some((call) => call[0] === "spctl"),
    false,
  );
});

test("stapler preserves process launch errors without retrying", (t) => {
  const error = new Error("spawn xcrun ENOENT");
  const { waits } = mockNotarization(t, () => ({ status: null, error }));

  assert.throws(
    () => notarizeDmg("/tmp/Test.dmg", "/tmp/Test.app", {}),
    (actual) => actual === error,
  );
  assert.equal(waits.mock.callCount(), 0);
});

test("successful ticket operations proceed without waiting or warnings", (t) => {
  const { calls, waits, warnings } = mockNotarization(t, () => ({ status: 0 }));

  notarizeDmg("/tmp/Test.dmg", "/tmp/Test.app", {});

  assert.equal(calls.filter((call) => call[1] === "stapler").length, 4);
  assert.equal(waits.mock.callCount(), 0);
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal(calls.at(-1)[0], "spctl");
});

test("formal signatures require Developer ID, a secure timestamp and hardened runtime", () => {
  const team = "ABCDEFGHIJ";
  const details = `Executable=/tmp/XiaoWei.app/Contents/MacOS/XiaoWei
CodeDirectory v=20500 size=400 flags=0x10000(runtime) hashes=8+7 location=embedded
Authority=Developer ID Application: Release Publisher (${team})
Authority=Developer ID Certification Authority
Timestamp=Oct 23, 2026 at 10:00:00 AM
TeamIdentifier=${team}`;
  verifySigningDetails(details, team);
  assert.throws(() => verifySigningDetails(details, "KLMNOPQRST"), /Team ID/);
  assert.throws(() =>
    verifySigningDetails(details.replace("Developer ID Application", "Apple Development"), team),
  );
  assert.throws(
    () => verifySigningDetails(details.replace("0x10000(runtime)", "0x0(none)"), team),
    /hardened runtime/,
  );
  assert.throws(() => verifySigningDetails("Signature=adhoc\nTeamIdentifier=not set", team));
  assert.throws(
    () => verifySigningDetails(details.replace(/^Timestamp=.+\n/m, ""), team),
    /secure timestamp/,
  );
  assert.throws(
    () => verifySigningDetails(details.replace(/^Timestamp=.+\n/m, ""), team, false),
    /secure timestamp/,
  );
  verifySigningDetails(details.replace("0x10000(runtime)", "0x0(none)"), team, false);
});

test("formal release preflight rejects missing credentials, nonmatching tags and keys before building", () => {
  const keys = generateKeyPairSync("ed25519");
  const seed = keys.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const key = keys.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const env = {
    CSC_LINK: "explicit-test-certificate",
    CSC_KEY_PASSWORD: "test-only-password",
    CSC_NAME: "Developer ID Application: Release Publisher (ABCDEFGHIJ)",
    APPLE_TEAM_ID: "ABCDEFGHIJ",
    APPLE_ID: "publisher@example.test",
    APPLE_APP_SPECIFIC_PASSWORD: "test-only-notarization-password",
    SPARKLE_ED_PUBLIC_KEY: key,
    SPARKLE_ED_PRIVATE_KEY: seed.toString("base64"),
  };
  assert.deepEqual(signingConfiguration(env), {
    team: "ABCDEFGHIJ",
    identity: "Release Publisher (ABCDEFGHIJ)",
  });
  const configPath = fileURLToPath(
    new URL("../../desktop/electron-builder.mac.cjs", import.meta.url),
  );
  const configResult = spawnSync(
    process.execPath,
    ["-e", `process.stdout.write(JSON.stringify(require(${JSON.stringify(configPath)})))`],
    { encoding: "utf8", env: { ...env, XIAOWEI_MAC_SIGNED: "1", PATH: process.env.PATH } },
  );
  assert.equal(configResult.status, 0, configResult.stderr);
  const config = JSON.parse(configResult.stdout);
  assert.equal(config.mac.identity, "Release Publisher (ABCDEFGHIJ)");
  assert.equal(config.mac.type, "distribution");
  assert.equal(config.mac.hardenedRuntime, true);
  assert.equal(config.mac.notarize, false);
  assert.equal(config.dmg.sign, true);
  assert.deepEqual(checkRelease(`v${version}`, version, env), {
    tag: `v${version}`,
    version,
    team: "ABCDEFGHIJ",
  });
  assert.throws(() => checkRelease("wrong-tag", version, {}), /Release tag/);
  for (const name of [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_NAME",
    "APPLE_TEAM_ID",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
  ]) {
    assert.throws(() => signingConfiguration({ ...env, [name]: "" }), new RegExp(name));
  }
  assert.throws(() => signingConfiguration({ ...env, APPLE_TEAM_ID: "personal-name" }), /Team ID/);
  assert.throws(() =>
    signingConfiguration({ ...env, CSC_NAME: "Apple Development: Release Publisher (ABCDEFGHIJ)" }),
  );
  assert.throws(() =>
    signingConfiguration({ ...env, CSC_NAME: "Developer ID Application: Other (KLMNOPQRST)" }),
  );
  assert.throws(() => verifyUpdateKeyPair(key, ""), /SPARKLE_ED_PRIVATE_KEY/);
  assert.throws(() => verifyUpdateKeyPair(key, "invalid"), /Base64/);
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  assert.throws(
    () => verifyUpdateKeyPair(other.subarray(-32).toString("base64"), seed.toString("base64")),
    /match/,
  );

  // Legacy official exports contain the clamped SHA-512 seed expansion and the public key.
  const expanded = createHash("sha512").update(seed).digest();
  expanded[0] &= 248;
  expanded[31] &= 63;
  expanded[31] |= 64;
  const legacy = Buffer.concat([expanded, Buffer.from(key, "base64")]).toString("base64");
  verifyUpdateKeyPair(key, legacy);
  assert.equal(deriveUpdatePublicKey(seed.toString("base64")), key);
  assert.equal(deriveUpdatePublicKey(seed.toString("base64").replace(/=+$/, "")), key);
  assert.equal(deriveUpdatePublicKey(legacy), key);
  verifyUpdateKeyPair(key, seed.toString("base64").replace(/=+$/, ""));
});

test("release inputs reject prereleases, noncanonical versions and invalid verification keys", () => {
  for (const version of ["", "v1.2.3", "1.2.3-beta.1", "1.2", "01.2.3", "1.2.3\n"]) {
    assert.throws(() => releaseVersion(version));
  }
  assert.equal(releaseVersion("1.2.3"), "1.2.3");
  for (const key of [
    undefined,
    "",
    "placeholder",
    Buffer.alloc(31).toString("base64"),
    "!".repeat(44),
  ]) {
    assert.throws(() => publicKey(key));
  }
  const { publicKey: key } = generateKeyPairSync("ed25519");
  const encoded = key.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  assert.equal(publicKey(encoded), encoded);
});

test("appcast generation rejects an unrelated tag before using credentials or invoking Sparkle", () => {
  const script = fileURLToPath(new URL("../release/generate-appcast.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "wrong/tag"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected release tag/);
  assert.equal(result.stdout, "");
});

test("release notes require a matching version and substantive content", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "xiaowei-release-notes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "1.2.3.md");
  assert.throws(() => readReleaseNotes("1.2.3", directory), /ENOENT/);
  assert.throws(() => readReleaseNotes("../1.2.3", directory), /stable x.y.z/);

  for (const invalid of ["", "# XiaoWei 1.2.2\n\n- 修复问题\n"]) {
    writeFileSync(path, invalid);
    assert.throws(() => readReleaseNotes("1.2.3", directory), /must start with/);
  }
  for (const empty of ["\n", "\n## 修复\n", "\n<!-- 待填写 -->\n"]) {
    writeFileSync(path, `# XiaoWei 1.2.3\n${empty}`);
    assert.throws(() => readReleaseNotes("1.2.3", directory), /must contain update details/);
  }

  const markdown = "# XiaoWei 1.2.3\r\n\r\n- 修复更新说明。\r\n";
  writeFileSync(path, markdown);
  assert.deepEqual(readReleaseNotes("1.2.3", directory), { path, markdown });
});

test("release notes CLI validates the current release and rejects a mismatched tag", () => {
  const script = fileURLToPath(new URL("../release/release-notes.mjs", import.meta.url));
  const valid = spawnSync(process.execPath, [script, `v${version}`], { encoding: "utf8" });
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Release notes verified/);

  const invalid = spawnSync(process.execPath, [script, "wrong/tag"], { encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Expected release tag/);
});

test("Sparkle embeds the release Markdown in a signed feed without a separate notes URL", {
  skip: process.platform !== "darwin",
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), "xiaowei-appcast-notes-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const app = join(directory, "Notes.app");
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  fs.copyFileSync("/usr/bin/true", join(app, "Contents/MacOS/Notes"));
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const privateKey = keys.privateKey
    .export({ format: "der", type: "pkcs8" })
    .subarray(-32)
    .toString("base64");
  writeFileSync(
    join(app, "Contents/Info.plist"),
    `<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.tctony.xiaowei.notes-test</string>
  <key>CFBundleName</key><string>Notes</string>
  <key>CFBundleExecutable</key><string>Notes</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.2.3</string>
  <key>CFBundleShortVersionString</key><string>1.2.3</string>
  <key>SURequireSignedFeed</key><true/>
  <key>SUPublicEDKey</key><string>${key}</string>
</dict></plist>`,
  );
  const signed = spawnSync("codesign", ["--force", "--sign", "-", app]);
  assert.equal(signed.status, 0, signed.stderr.toString());
  const archivePath = join(directory, "Notes-1.2.3.zip");
  const zipped = spawnSync("ditto", ["-c", "-k", "--keepParent", app, archivePath]);
  assert.equal(zipped.status, 0, zipped.stderr.toString());

  const markdown = "# XiaoWei 1.2.3\n\n## 修复\n\n- 更新说明 & `<内容>`\n";
  writeFileSync(join(directory, "1.2.3.md"), markdown);
  const notes = readReleaseNotes("1.2.3", directory).markdown;
  const output = join(directory, "appcast.xml");
  generateAppcast({
    archivePath,
    output,
    version: "1.2.3",
    urlPrefix: "https://example.test/",
    key,
    privateKey,
    notesUrl: "https://github.com/tctony-labs/xiaowei/releases",
    notes,
  });
  const xml = readFileSync(output, "utf8");
  assert.match(xml, /<description[^>]*sparkle:format="markdown"/);
  assert.ok(xml.includes(`<![CDATA[${markdown}]]>`), xml);
  assert.match(
    xml,
    /<sparkle:fullReleaseNotesLink>https:\/\/github.com\/tctony-labs\/xiaowei\/releases</,
  );
  assert.doesNotMatch(xml, /<sparkle:releaseNotesLink>/);
  verifySignedAppcast({ feed: Buffer.from(xml), key });
});

test("appcast generation requires an explicit signing key rather than using the user's Keychain", () => {
  const script = fileURLToPath(new URL("../release/generate-appcast.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, `v${version}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SPARKLE_ED_PRIVATE_KEY is required/);
  assert.equal(result.stdout, "");
});

test("release verification checks actual archive signatures, the public key, version and download destination", () => {
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const archive = Buffer.from("test update archive");
  const signature = sign(null, archive, keys.privateKey).toString("base64");
  const url =
    "https://github.com/tctony-labs/xiaowei/releases/download/v1.2.3/XiaoWei-1.2.3-arm64.zip";
  const xml = `<item><sparkle:version>1.2.3</sparkle:version>
    <enclosure url="${url}" length="${archive.length}" sparkle:edSignature="${signature}" />
  </item>`;
  const input = { xml, archive, key, version: "1.2.3", url };
  verifyUpdateArchive(input);
  assert.throws(() =>
    verifyUpdateArchive({ ...input, archive: Buffer.from("tampered contents!!") }),
  );
  assert.throws(() => verifyUpdateArchive({ ...input, version: "1.2.4" }));
  assert.throws(() => verifyUpdateArchive({ ...input, url: "https://example.com/update.zip" }));
  assert.throws(() => verifyUpdateArchive({ ...input, xml: xml.replace(signature, "") }));
  const other = generateKeyPairSync("ed25519").publicKey;
  const otherKey = other.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  assert.throws(() => verifyUpdateArchive({ ...input, key: otherKey }), /signature does not match/);
});

test("packaging keeps local HTTP and test identity out of production and enables required Sparkle validation", () => {
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const env = {
    PATH: process.env.PATH,
    SPARKLE_ED_PUBLIC_KEY: key.subarray(-32).toString("base64"),
    XIAOWEI_MAC_SIGNED: "0",
  };
  const configPath = new URL("../../desktop/electron-builder.mac.cjs", import.meta.url);
  for (const tag of [undefined, localUpdateTag, "inspect"]) {
    const local = tag === localUpdateTag;
    const environment = { ...env };
    if (tag) environment.XIAOWEI_MAC_TAG = tag;
    if (local) environment.XIAOWEI_LOCAL_UPDATE_VERSION = "0.1.1";
    if (tag === "inspect") delete environment.SPARKLE_ED_PUBLIC_KEY;
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `process.stdout.write(JSON.stringify(require(${JSON.stringify(fileURLToPath(configPath))})))`,
      ],
      { encoding: "utf8", env: environment },
    );
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout);
    assert.equal(config.mac.identity, "-");
    assert.equal(config.mac.hardenedRuntime, false);
    assert.equal(config.extraMetadata?.xiaoweiTag, tag);
    if (tag === "inspect") {
      assert.equal(config.appId, "com.tctony.xiaowei.inspect");
      assert.equal(config.productName, "XiaoWei Inspect");
      assert.equal(config.extraMetadata.localUpdate, false);
      assert.equal(config.mac.extendInfo.SUFeedURL, undefined);
      assert.equal(config.mac.extendInfo.NSAppTransportSecurity, undefined);
      assert.deepEqual(config.extraFiles, []);
      assert.ok(config.directories.output.endsWith("/dist/isolated/inspect"));
      continue;
    }
    assert.equal(config.mac.extendInfo.SURequireSignedFeed, true);
    assert.equal(config.mac.extendInfo.SUVerifyUpdateBeforeExtraction, true);
    const ignored = (path) =>
      config.mac.signIgnore.some((pattern) => new RegExp(pattern).test(path));
    assert.ok(ignored("App.app/Contents/Resources/app.asar"));
    assert.ok(ignored("App.app/Contents/Frameworks/Electron.framework/Resources/MainMenu.nib"));
    assert.ok(!ignored("App.app/Contents/Resources/app.asar.unpacked/node_modules/rust/rust.node"));
    assert.ok(!ignored("App.app/Contents/Resources/bin/xiaowei-inspect"));
    assert.ok(config.mac.binaries.includes("Contents/Resources/bin/xiaowei-inspect"));
    assert.ok(!ignored("App.app/Contents/Resources/bin/rg"));
    assert.ok(config.mac.binaries.includes("Contents/Resources/bin/rg"));
    assert.ok(config.extraResources.some(({ to }) => to === "bin/rg"));
    assert.ok(!ignored("App.app/Contents/Frameworks/Sparkle.framework/Versions/B/Sparkle"));
    assert.ok(
      !ignored("App.app/Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"),
    );
    assert.equal(config.appId, local ? "com.tctony.xiaowei.local-update" : "com.tctony.xiaowei");
    if (local) {
      assert.equal(config.productName, "XiaoWei Local Update");
      assert.equal(config.extraMetadata.localUpdate, true);
      assert.ok(config.directories.output.endsWith("/dist/local-update/0.1.1"));
      assert.equal(config.extraMetadata.version, "0.1.1");
      assert.equal(config.mac.extendInfo.SUFeedURL, `${localUpdateOrigin}/appcast.xml`);
      assert.deepEqual(config.mac.extendInfo.NSAppTransportSecurity, {
        NSAllowsLocalNetworking: true,
      });
    } else {
      assert.equal(config.mac.extendInfo.NSAppTransportSecurity, undefined);
      assert.match(config.mac.extendInfo.SUFeedURL, /^https:\/\/github.com\//);
    }
  }
});

test("package CLI rejects unsafe, missing and duplicate tags before building", macOnly, () => {
  const script = fileURLToPath(new URL("../release/package-mac.mjs", import.meta.url));
  for (const args of [["--tag"], ["--tag", "../x"], ["--tag", ""], ["--tag=x", "--tag=y"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tag/i);
  }
  assert.throws(() => packageMac({ tag: "inspect", signed: true }), /Developer ID/);
  assert.throws(() => packageMac({ tag: "inspect", localVersion: "0.1.2" }), /local-update tag/);
});

test("local HTTP source serves exact signed bytes, failure scenarios and no unrelated files", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "local-update-server-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
  const archive = Buffer.from("PK local update test archive");
  const filename = "XiaoWei Local Update-0.1.1-arm64.zip";
  const url = `${localUpdateOrigin}/${encodeURIComponent(filename)}`;
  const signature = sign(null, archive, keys.privateKey).toString("base64");
  const content = `<item><sparkle:version>0.1.1</sparkle:version>
    <enclosure url="${url}" length="${archive.length}" sparkle:edSignature="${signature}" />
  </item>`;
  const feedSignature = sign(null, Buffer.from(content), keys.privateKey).toString("base64");
  const metadata = `edSignature: ${feedSignature}\nlength: ${Buffer.byteLength(content)}\n`;
  const xml = `${content}<!-- sparkle-signatures:\n${metadata}-->`;
  mkdirSync(join(directory, "source"));
  writeFileSync(join(directory, "source/appcast.xml"), xml);
  writeFileSync(join(directory, "source", filename), archive);
  writeFileSync(
    join(directory, "test.json"),
    JSON.stringify({ key, archive: filename, newVersion: "0.1.1" }),
  );

  for (const scenario of ["valid", "invalid-feed", "invalid-archive"]) {
    const server = createLocalUpdateServer(directory, scenario);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const feed = await fetch(`${origin}/appcast.xml`);
      assert.equal(feed.status, 200);
      assert.equal(feed.headers.get("cache-control"), "no-store");
      const servedXml = await feed.text();
      assert.equal(servedXml === xml, scenario !== "invalid-feed");
      const signedFeed = { feed: Buffer.from(servedXml), key };
      if (scenario === "invalid-feed") assert.throws(() => verifySignedAppcast(signedFeed));
      else verifySignedAppcast(signedFeed);
      const head = await fetch(`${origin}/${encodeURIComponent(filename)}`, { method: "HEAD" });
      assert.equal(Number(head.headers.get("content-length")), archive.length);
      const download = await fetch(`${origin}/${encodeURIComponent(filename)}`);
      const servedArchive = Buffer.from(await download.arrayBuffer());
      const input = { xml, archive: servedArchive, key, version: "0.1.1", url };
      if (scenario === "invalid-archive") assert.throws(() => verifyUpdateArchive(input));
      else verifyUpdateArchive(input);
      assert.equal((await fetch(`${origin}/test.json`)).status, 404);
      assert.equal((await fetch(`${origin}/appcast.xml`, { method: "POST" })).status, 405);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test(
  "content verification runs before signing checks and blocks distribution on failure",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t);
    const previous = childProcess.spawnSync;
    t.mock.method(childProcess, "spawnSync", (command, args, ...options) => {
      if (String(args[0]).endsWith("/verify-package-content.mjs")) {
        calls.push([command, ...args]);
        return { status: 1 };
      }
      return previous(command, args, ...options);
    });
    syncBuiltinESMExports();
    assert.throws(() => packageMac({ build: false }), /failed with status 1/);
    assert.ok(calls.some((call) => String(call[1]).endsWith("/verify-package-content.mjs")));
    assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
    assert.ok(!calls.some((call) => call[0] === "codesign" || call[0] === "ditto"));
  },
);

test(
  "packaging rejects resource code-signing xattrs before creating update archives",
  macOnly,
  (t) => {
    const { calls } = mockPackaging(t);
    const previous = childProcess.spawnSync;
    t.mock.method(childProcess, "spawnSync", (command, args, ...options) => {
      if (command === "xattr") {
        return {
          status: 0,
          stdout: "App.app/Contents/Resources/app.asar: com.apple.cs.CodeDirectory\n",
        };
      }
      return previous(command, args, ...options);
    });
    syncBuiltinESMExports();
    assert.throws(() => packageMac({ build: false }), /resource code-signing xattrs/);
    assert.equal(calls.filter((call) => call.includes("electron-builder")).length, 1);
    assert.ok(!calls.some((call) => call[0] === "ditto"));
  },
);
