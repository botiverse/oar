import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { defineRuntime, orient, RuntimeRegistry } from "../packages/oar/src/index.js";
import { executableInstallation } from "../packages/oar/src/shared/installation.js";

const tempDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeWrapper(binDir: string, script: string): string {
  if (process.platform === "win32") {
    const cmd = path.join(binDir, "slow-cli.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = path.join(binDir, "slow-cli");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function writeSlowCli(helpDelayMs: number, versionDelayMs: number): string {
  const dir = makeScratchDir("oar-install-timeout-");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "slow-cli.mjs");
  writeFileSync(
    script,
    [
      "const args = process.argv.slice(2);",
      `const delay = args[0] === '--version' ? ${String(versionDelayMs)} : ${String(helpDelayMs)};`,
      "setTimeout(() => {",
      String.raw`  if (args[0] === '--version') { process.stdout.write('1.0.0\n'); }`,
      "  process.exit(0);",
      "}, delay);",
    ].join("\n"),
  );
  return writeWrapper(dir, script);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executableInstallation rejects invalid timeoutMs before running any subprocess", async () => {
  const probe = executableInstallation("OAR_TEST_TIMEOUT_BIN", "nonexistent-oar-test-cli");
  await Promise.all([0, -1, Number.NaN, Number.POSITIVE_INFINITY].map(async (timeoutMs) => {
    await expect(probe({ timeoutMs })).rejects.toThrow(RangeError);
  }));
});

test("executableInstallation bounds a hanging readiness subprocess by timeoutMs", async () => {
  const bin = writeSlowCli(10_000, 0);
  const probe = executableInstallation("OAR_TEST_TIMEOUT_BIN", "slow-cli", [], ["--help"]);
  const started = Date.now();
  await expect(probe({ env: { OAR_TEST_TIMEOUT_BIN: bin, PATH: "" }, timeoutMs: 200 }))
    .rejects.toThrow(/timeout after/u);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("executableInstallation shares one wall-clock timeoutMs budget across readiness and --version", async () => {
  const bin = writeSlowCli(150, 10_000);
  const probe = executableInstallation("OAR_TEST_TIMEOUT_BIN", "slow-cli", [], ["--help"]);
  const started = Date.now();
  await expect(probe({ env: { OAR_TEST_TIMEOUT_BIN: bin, PATH: "" }, timeoutMs: 300 }))
    .rejects.toThrow(/timeout after/u);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("orient forwards its budget timeoutMs to runtime.installation", async () => {
  const received: (number | undefined)[] = [];
  const fixture = defineRuntime({
    id: "timeout-probe",
    installation: async (options) => {
      await Promise.resolve();
      received.push(options?.timeoutMs);
      return { kind: "not_found" };
    },
    session: async () => { throw new Error("unused"); },
  });
  await orient(new RuntimeRegistry([fixture]), { timeoutMs: 500 });
  expect(received).toHaveLength(1);
  expect(received[0]).toBeGreaterThan(0);
  expect(received[0]).toBeLessThanOrEqual(500);
});
