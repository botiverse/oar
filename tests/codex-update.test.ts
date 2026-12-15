import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { codexUpgrade } from "../packages/oar/src/runtimes/codex/update.js";
import type { AvailableInstallation } from "../packages/oar/src/contracts/installation.js";
import { fakeRuntime as makeFakeRuntime, printingExecutable } from "./fixtures/update-fixtures.js";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "oar-codex-update-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function executable(command: string, version: string): AvailableInstallation {
  return { kind: "available", via: "executable", command, version };
}

test("codexUpgrade short-circuits to unsupported_installation when doctor reports manual or unknown without latest version", async () => {
  const doctor = JSON.stringify({
    overallStatus: "ok",
    checks: { "updates.status": { details: { "update action": "manual or unknown" } } },
  });
  const fake = makeFakeRuntime(dir, "codex-manual-no-latest", {
    version: "0.167.0-alpha.4.1",
    target: "0.177.0",
    mode: "fail",
    doctorOutput: doctor,
  });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.167.0-alpha.4.1"));
  assert.deepEqual(result, {
    kind: "unsupported",
    reason: "unsupported_installation",
    detail: "codex update cannot update this copy",
  });
  assert.equal(fake.read().updateArgs, undefined);
});

test("codexUpgrade normalizes codex update's unrecognized-installation refusal to unsupported_installation", async () => {
  const refusal = "Error: Could not detect the Codex installation method. Update Codex manually using the method you originally installed.\n";
  const fake = makeFakeRuntime(dir, "codex-unmanaged-output", {
    version: "0.167.0-alpha.4.1",
    target: "0.177.0",
    mode: "fail",
    doctorOutput: "not json",
    failureOutput: refusal,
  });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.167.0-alpha.4.1"));
  assert.deepEqual(result, {
    kind: "unsupported",
    reason: "unsupported_installation",
    detail: "codex update cannot update this copy",
  });
});

test("codexUpgrade keeps unrelated codex update failures as failed", async () => {
  const fake = makeFakeRuntime(dir, "codex-other-fail", {
    version: "0.167.0-alpha.4.1",
    target: "0.177.0",
    mode: "fail",
    doctorOutput: "not json",
    failureOutput: "Error: network unreachable\n",
  });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.167.0-alpha.4.1"));
  assert.deepEqual(result, {
    kind: "failed",
    reason: "unknown",
    exitCode: 3,
    output: "Error: network unreachable\n",
  });
});

test("codexUpgrade keeps exit-0 unreadable version read-back as failed", async () => {
  const unreadable = printingExecutable({
    dir,
    name: "codex-exit0-unreadable",
    line: "Error: Could not detect the Codex installation method.",
    exitCode: 0,
  });
  const result = await codexUpgrade(executable(unreadable, "codex-cli 0.167.0-alpha.4.1"));
  assert.equal(result.kind, "failed");
  assert.equal(result.exitCode, 0);
});

test("codexUpgrade keeps permission_denied failures even when output contains the unmanaged line", async () => {
  const output = "npm error code EACCES\nError: Could not detect the Codex installation method.\n";
  const fake = makeFakeRuntime(dir, "codex-eacces-and-phrase", {
    version: "0.167.0-alpha.4.1",
    target: "0.177.0",
    mode: "fail",
    doctorOutput: "not json",
    failureOutput: output,
  });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.167.0-alpha.4.1"));
  assert.deepEqual(result, { kind: "failed", reason: "permission_denied", exitCode: 3, output });
});

test("codexUpgrade keeps errors that only quote the unmanaged phrase mid-line as failed", async () => {
  const output = "wrapper failed: Error: Could not detect the Codex installation method.\n";
  const fake = makeFakeRuntime(dir, "codex-quoted-phrase", {
    version: "0.167.0-alpha.4.1",
    target: "0.177.0",
    mode: "fail",
    doctorOutput: "not json",
    failureOutput: output,
  });
  const result = await codexUpgrade(executable(fake.command, "codex-cli 0.167.0-alpha.4.1"));
  assert.deepEqual(result, { kind: "failed", reason: "unknown", exitCode: 3, output });
});
