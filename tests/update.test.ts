import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  DEFAULT_UPGRADE_TIMEOUT_MS,
  type UpdateCheck,
  type UpdateChecker,
} from "../packages/oar/src/index.js";
import { codexCheckUpdate, codexUpgrade } from "../packages/oar/src/runtimes/codex/update.js";
import { kimiUpgrade, kimiUpgrader } from "../packages/oar/src/runtimes/kimi/update.js";
import { CHECK_TIMEOUT_MS, comparedCheck, executableUpdate, upgradeExecutable } from "../packages/oar/src/shared/update.js";
import { workerExited, fakeRuntime as makeFakeRuntime, printingExecutable, type FakeRuntime, type FakeState } from "./fixtures/update-fixtures.js";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "oar-update-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Installation = Parameters<typeof upgradeExecutable>[0];

function executable(command: string, version: string): Installation {
  return { kind: "available", via: "executable", command, version };
}

function fakeRuntime(name: string, state: FakeState): FakeRuntime {
  return makeFakeRuntime(dir, name, state);
}

function fixedCheck(check: UpdateCheck): UpdateChecker {
  return async () => {
    await Promise.resolve();
    return check;
  };
}

const available: UpdateCheck = { kind: "ok", installed: "1.0.0", latest: "1.1.0", updateAvailable: true, source: "fixture" };

async function withUserAgent<T>(body: () => Promise<T>): Promise<T> {
  const previous = process.env.npm_config_user_agent;
  process.env.npm_config_user_agent = "pnpm/11.22.0";
  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env.npm_config_user_agent;
    } else {
      process.env.npm_config_user_agent = previous;
    }
  }
}

test("an upgrade is judged by the version the same executable reports afterwards", async () => {
  const fake = fakeRuntime("upgrades", { version: "1.0.0", target: "1.1.0", mode: "upgrade" });
  const result = await withUserAgent(async () => {
    const upgrade = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update", "--yes"] });
    return upgrade;
  });
  assert.deepEqual(result, { kind: "upgraded", from: "1.0.0", to: "1.1.0", output: "Updated to 1.1.0\n" });
  assert.deepEqual(fake.read().updateArgs, ["--yes"]);
  assert.equal(fake.read().sawUserAgent, false);
});

test("an updater that claims success without moving the version is unchanged, not upgraded", async () => {
  const fake = fakeRuntime("noop", { version: "1.0.0", target: "1.1.0", mode: "noop" });
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update"] });
  assert.deepEqual(result, { kind: "unchanged", version: "1.0.0", output: "Update ran successfully!\n" });
});

test("a failing updater is failed with its exit code and output", async () => {
  const fake = fakeRuntime("fails", { version: "1.0.0", target: "1.1.0", mode: "fail" });
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update"] });
  assert.deepEqual(result, { kind: "failed", reason: "unknown", exitCode: 3, output: "error: failed to download update\n" });
});

test.each([
  ["npm error code EACCES\nnpm error syscall rename\n", "permission_denied"],
  ["npm ERR! code EPERM\r\n", "permission_denied"],
  ["npm error code EPERMISSION\n", "unknown"],
  ["[oar: stopped the updater after 1000 ms]\nEACCES\n", "unknown"],
] as const)("classifies only explicit npm permission diagnostics: %s", async (failureOutput, reason) => {
  const fake = fakeRuntime("diagnostic", { version: "1.0.0", target: "1.1.0", mode: "fail", failureOutput });
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update"] });
  assert.deepEqual(result, { kind: "failed", reason, exitCode: 3, output: failureOutput });
});

test("an updater that prompts reads end of input instead of waiting", async () => {
  const fake = fakeRuntime("prompts", { version: "1.0.0", target: "1.1.0", mode: "prompt" });
  const started = Date.now();
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update"] }, { timeoutMs: 20_000 });
  assert.equal(result.kind, "unchanged");
  assert.ok(Date.now() - started < 15_000);
});

test("no updater runs when the check says the installation is current", async () => {
  const fake = fakeRuntime("current", { version: "1.1.0", target: "1.1.0", mode: "fail" });
  const current: UpdateCheck = { kind: "ok", installed: "1.1.0", latest: "1.1.0", updateAvailable: false, source: "fixture" };
  const result = await upgradeExecutable(executable(fake.command, "fake 1.1.0"), { check: fixedCheck(current), args: ["update"] });
  assert.deepEqual(result, { kind: "current", version: "1.1.0", check: current });
  assert.equal(fake.read().updateArgs, undefined);
});

/** A check like the runtimes' own: the installed version from the installation, 1.1.0 released. */
const checkFromInstallation: UpdateChecker = async (installation) => {
  await Promise.resolve();
  const update = executableUpdate(installation);
  return update.kind === "executable" ? comparedCheck(update.installed, "1.1.0", "fixture") : update.check;
};

test("an executable that updated itself since its probe is checked and judged by what it says now", async () => {
  // Probed at 1.0.0; the runtime then updated itself in the background (claude's native install does).
  const fake = fakeRuntime("self-updated", { version: "1.1.0", target: "1.1.0", mode: "noop" });
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: checkFromInstallation, args: ["update"] });
  assert.deepEqual(result, {
    kind: "current",
    version: "1.1.0",
    check: { kind: "ok", installed: "1.1.0", latest: "1.1.0", updateAvailable: false, source: "fixture" },
  });
  assert.equal(fake.read().updateArgs, undefined);
});

test.each([
  ["unsupported_installation", "no official release manifest"],
  ["package_manager", "this copy updates through Homebrew"],
  ["unmanaged_installation", "codex update cannot update this copy"],
] as const)("an unavailable check with %s short-circuits to unsupported_installation without running the updater", async (reason, detail) => {
  const fake = fakeRuntime(`short-circuit-${reason}`, { version: "1.0.0", target: "1.1.0", mode: "fail" });
  const withDetail = await upgradeExecutable(
    executable(fake.command, "fake 1.0.0"),
    { check: fixedCheck({ kind: "unavailable", reason, detail }), args: ["update"] },
  );
  assert.deepEqual(withDetail, { kind: "unsupported", reason: "unsupported_installation", detail });
  assert.equal(fake.read().updateArgs, undefined);

  const withoutDetail = await upgradeExecutable(
    executable(fake.command, "fake 1.0.0"),
    { check: fixedCheck({ kind: "unavailable", reason }), args: ["update"] },
  );
  assert.deepEqual(withoutDetail, { kind: "unsupported", reason: "unsupported_installation" });
  assert.equal("detail" in withoutDetail, false);
  assert.equal(fake.read().updateArgs, undefined);
});

test.each(["lookup_failed", "version_unreadable", "updates_disabled"] as const)(
  "an unavailable check with %s still lets the updater run and speak for itself",
  async (reason) => {
    const fake = fakeRuntime(`fallthrough-${reason}`, { version: "1.0.0", target: "1.1.0", mode: "upgrade" });
    const result = await upgradeExecutable(
      executable(fake.command, "fake 1.0.0"),
      { check: fixedCheck({ kind: "unavailable", reason, detail: "transient" }), args: ["update"] },
    );
    assert.equal(result.kind, "upgraded");
    assert.deepEqual(fake.read().updateArgs, []);
  },
);

test("default update check and upgrade timeouts are exported from the package root", () => {
  assert.equal(DEFAULT_UPDATE_CHECK_TIMEOUT_MS, 20_000);
  assert.equal(DEFAULT_UPGRADE_TIMEOUT_MS, 600_000);
  assert.equal(CHECK_TIMEOUT_MS, DEFAULT_UPDATE_CHECK_TIMEOUT_MS);
});

test("upgradeExecutable caps the pre-check timeout at CHECK_TIMEOUT_MS while keeping smaller caller bounds", async () => {
  const fake = fakeRuntime("check-timeout-cap", { version: "1.1.0", target: "1.1.0", mode: "fail" });
  const current: UpdateCheck = { kind: "ok", installed: "1.1.0", latest: "1.1.0", updateAvailable: false, source: "fixture" };
  const seen: (number | undefined)[] = [];
  const check: UpdateChecker = async (_installation, options) => {
    await Promise.resolve();
    seen.push(options?.timeoutMs);
    return current;
  };
  await upgradeExecutable(executable(fake.command, "fake 1.1.0"), { check, args: ["update"] }, { timeoutMs: 300_000 });
  await upgradeExecutable(executable(fake.command, "fake 1.1.0"), { check, args: ["update"] }, { timeoutMs: 2500 });
  await upgradeExecutable(executable(fake.command, "fake 1.1.0"), { check, args: ["update"] });
  assert.deepEqual(seen, [CHECK_TIMEOUT_MS, 2500, undefined]);
});

test("a bundled installation has no upgrade", async () => {
  const result = await upgradeExecutable({ kind: "available", via: "bundled" }, { check: fixedCheck(available), args: [] });
  assert.equal(result.kind === "unsupported" ? result.reason : result.kind, "unsupported_installation");
});

test("kimi before 0.43.0 cannot upgrade without a terminal", async () => {
  const result = await kimiUpgrade(executable(path.join(dir, "kimi"), "0.38.0"));
  assert.equal(result.kind === "unsupported" ? result.reason : result.kind, "requires_terminal");
});


test("kimi from 0.43.0 runs its updater with -y", async () => {
  const fake = fakeRuntime("kimi-new", { version: "0.43.0", target: "2.1.1", mode: "upgrade" });
  const result = await kimiUpgrader(fixedCheck({ ...available, installed: "0.43.0", latest: "2.1.1" }))(executable(fake.command, "0.43.0"));
  assert.equal(result.kind === "upgraded" ? result.to : result.kind, "2.1.1");
  assert.deepEqual(fake.read().updateArgs, ["-y"]);
});



test.skipIf(process.platform === "win32")("a timed out updater is stopped with everything it started", async () => {
  const fake = fakeRuntime("hangs", { version: "1.0.0", target: "1.1.0", mode: "hang" });
  const result = await upgradeExecutable(executable(fake.command, "fake 1.0.0"), { check: fixedCheck(available), args: ["update"] }, { timeoutMs: 1000 });
  assert.ok(result.kind === "failed");
  assert.equal(result.reason, "timed_out");
  assert.match(result.output, /stopped the updater after 1000 ms/u);
  expect(await workerExited(fake)).toBe(true);
});

test("codex's check reads doctor's JSON even when doctor exits 1", async () => {
  const doctor = JSON.stringify({ overallStatus: "fail", checks: { "updates.status": { details: { "latest version": "0.159.3", "latest version status": "newer version is available", "update action": "standalone installer" } } } });
  const command = printingExecutable({ dir, name: "codex-doctor", line: doctor, exitCode: 1 });
  const check = await codexCheckUpdate(executable(command, "codex-cli 0.158.0"));
  assert.equal(check.kind === "ok" && check.updateAvailable, true);
});

test("codexUpgrade returns unsupported_installation without running codex update when doctor reports manual or unknown", async () => {
  const doctor = JSON.stringify({
    overallStatus: "ok",
    checks: {
      "updates.status": {
        details: {
          "latest version": "0.177.0",
          "latest version status": "newer version is available",
          "update action": "manual or unknown",
        },
      },
    },
  });
  const fake = fakeRuntime("codex-manual", { version: "0.175.0", target: "0.177.0", mode: "fail", doctorOutput: doctor });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.175.0"));
  assert.deepEqual(result, {
    kind: "unsupported",
    reason: "unsupported_installation",
    detail: "codex update cannot update this copy",
  });
  assert.equal(fake.read().updateArgs, undefined);
});

test("OpenCode v2 runs upgrade without a check and re-reads the selected executable", async () => {
  const { opencodeRuntime } = await import("../packages/oar/src/runtimes/opencode/index.js");
  const fake = fakeRuntime("opencode-v2", { version: "2.2.7", target: "2.3.2", mode: "upgrade", bareVersion: true });
  const stale = executable(fake.command, "1.19.6");
  expect(opencodeRuntime.checkUpdate).toBeUndefined();
  expect(await opencodeRuntime.upgrade(stale)).toMatchObject({ kind: "upgraded", from: "2.2.7", to: "2.3.2" });
  expect(await opencodeRuntime.upgrade(stale)).toMatchObject({ kind: "unchanged", version: "2.3.2" });
  expect(fake.read().updateArgs).toEqual([]);
});

test.each([["1.19.6", "unsupported"], ["unknown", "failed"]])("OpenCode refuses to update an executable reporting %s even with a cached v2 version", async (version, kind) => {
  const { opencodeRuntime } = await import("../packages/oar/src/runtimes/opencode/index.js");
  const fake = fakeRuntime("opencode-refused", { version, target: "2.3.2", mode: "upgrade", bareVersion: true });
  expect(await opencodeRuntime.upgrade(executable(fake.command, "2.2.7"))).toMatchObject({ kind });
  expect(fake.read().updateArgs).toBeUndefined();
});
