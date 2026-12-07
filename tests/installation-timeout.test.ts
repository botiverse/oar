import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { bottegaRuntime, codebuddyRuntime, createBottegaRuntime, createCursorRuntime, createPiRuntime, defineRuntime, orient, piRuntime, RuntimeRegistry } from "../packages/oar/src/index.js";
import { createCybionRuntime } from "../packages/oar/src/community/cybion/index.js";
import { morphInstallation } from "../packages/oar/src/community/morph/installation.js";
import { bottegaInstallationFor } from "../packages/oar/src/runtimes/bottega/installation.js";
import { executableInstallation } from "../packages/oar/src/shared/installation.js";

const tempDirs: string[] = [];
const INVALID_TIMEOUTS = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, Number.MAX_SAFE_INTEGER] as const;

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeWrapper(binDir: string, name: string, script: string): string {
  if (process.platform === "win32") {
    const cmd = path.join(binDir, `${name}.cmd`);
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = path.join(binDir, name);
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
  return writeWrapper(dir, "slow-cli", script);
}

function writeFakeNpmDir(body: string): string {
  const dir = makeScratchDir("oar-fake-npm-");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "npm.mjs");
  writeFileSync(script, body);
  writeWrapper(dir, "npm", script);
  return dir;
}

function writeSlowMorph(): string {
  const dir = makeScratchDir("oar-slow-morph-");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "morph.mjs");
  writeFileSync(
    script,
    [
      "const [arg] = process.argv.slice(2);",
      "if (arg === '--version') { setTimeout(() => process.exit(1), 100); }",
      "else { setTimeout(() => process.exit(0), 10_000); }",
    ].join("\n"),
  );
  return writeWrapper(dir, "morph", script);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executableInstallation rejects invalid timeoutMs before running any subprocess", async () => {
  const probe = executableInstallation("OAR_TEST_TIMEOUT_BIN", "nonexistent-oar-test-cli");
  await Promise.all(INVALID_TIMEOUTS.map(async (timeoutMs) => {
    await expect(probe({ timeoutMs })).rejects.toThrow(RangeError);
  }));
});

test("custom InstallationProbe implementations reject invalid timeoutMs up front", async () => {
  const probes = [
    bottegaRuntime.installation,
    createBottegaRuntime({ carried: () => ({ command: process.execPath }) }).installation,
    codebuddyRuntime.installation,
    createCursorRuntime({ sdk: async () => { await Promise.resolve(); throw new Error("unused"); } }).installation,
    piRuntime.installation,
    morphInstallation,
    createCybionRuntime({ baseUrl: "http://127.0.0.1:1", apiKey: "test-key" }).installation,
  ];
  await Promise.all(probes.flatMap((probe) => INVALID_TIMEOUTS.map(async (timeoutMs) => {
    await expect(probe({ timeoutMs })).rejects.toThrow(RangeError);
  })));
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

test("morphInstallation shares timeoutMs across executable discovery and morph version", async () => {
  const previous = process.env.OAR_MORPH_BIN;
  process.env.OAR_MORPH_BIN = writeSlowMorph();
  const started = Date.now();
  try {
    await expect(morphInstallation({ timeoutMs: 300 })).rejects.toThrow(/timeout after/u);
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    if (previous === undefined) { delete process.env.OAR_MORPH_BIN; } else { process.env.OAR_MORPH_BIN = previous; }
  }
});

test("npm-global fallback probes throw on npm prefix timeout and return not_found on non-timeout npm exit", async () => {
  const home = makeScratchDir("oar-empty-home-");
  const slowNpmDir = writeFakeNpmDir("setTimeout(() => process.exit(0), 10_000);");
  const failingNpmDir = writeFakeNpmDir("process.exit(1);");
  const probes = [
    codebuddyRuntime.installation,
    bottegaInstallationFor({ compiledSingleExecutable: true }),
    createPiRuntime({ execution: "subprocess", command: "pi" }).installation,
  ];
  await Promise.all(probes.map(async (probe) => {
    await expect(probe({ env: { PATH: slowNpmDir, HOME: home, USERPROFILE: home, OAR_CODEBUDDY_BIN: "", OAR_BOTTEGA_BIN: "" }, timeoutMs: 250 }))
      .rejects.toThrow(/timeout after/u);
    await expect(probe({ env: { PATH: failingNpmDir, HOME: home, USERPROFILE: home, OAR_CODEBUDDY_BIN: "", OAR_BOTTEGA_BIN: "" }, timeoutMs: 2000 }))
      .resolves.toEqual({ kind: "not_found" });
  }));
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
