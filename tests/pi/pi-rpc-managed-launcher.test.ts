/* oxlint-disable max-statements -- End-to-end managed Pi layout setup and RPC session check. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { createPiRuntime } from "../../packages/oar/src/runtimes/pi/index.js";
import { clearInstallationCache } from "../../packages/oar/src/shared/installation.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";

const scratch = mkdtempSync(path.join(tmpdir(), "oar-pi-managed-"));
afterAll(() => {
  clearInstallationCache();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function createManagedPiFixture(home: string, work: string): {
  readonly env: Record<string, string | null>;
  readonly expectedCommand: string;
  readonly version: string;
  readonly envReport: string;
} {
  const agentDir = path.join(home, ".pi", "agent");
  const binDir = path.join(agentDir, "bin");
  const realPkgDir = realpathSync(path.resolve("packages/oar/node_modules/@earendil-works/pi-coding-agent"));
  const pkgPath = path.join(realPkgDir, "package.json");
  const pkgRecord = asRecord(parseJson(readFileSync(pkgPath, "utf8")));
  const version = typeof pkgRecord?.version === "string" ? pkgRecord.version : "";
  const releaseModules = path.join(agentDir, "install", "releases", version, "node_modules", "@earendil-works");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(releaseModules, { recursive: true });
  writeFileSync(path.join(agentDir, "install", "current-version"), `${version}\n`);
  symlinkSync(realPkgDir, path.join(releaseModules, "pi-coding-agent"), "junction");

  const launcherJs = path.join(binDir, "pi-launcher.js");
  writeFileSync(launcherJs, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const { spawnSync } = require("node:child_process");',
    'const agentDir = path.dirname(__dirname);',
    'const installRoot = path.join(agentDir, "install");',
    'const currentVersion = fs.readFileSync(path.join(installRoot, "current-version"), "utf8").trim();',
    'const packageDir = path.join(installRoot, "releases", currentVersion, "node_modules", "@earendil-works", "pi-coding-agent");',
    'const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));',
    'const binPath = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin.pi;',
    'const cliPath = path.resolve(packageDir, binPath);',
    'const result = spawnSync(process.execPath, [cliPath, ...process.argv.slice(2)], {',
    '  stdio: "inherit",',
    '  env: { ...process.env, PI_MANAGED_INSTALL_ROOT: installRoot },',
    '});',
    'if (result.error) throw result.error;',
    'process.exit(result.status ?? 1);',
  ].join("\n"));

  const env: Record<string, string | null> = {
    HOME: home,
    USERPROFILE: home,
    OAR_PI_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: null,
    PATH: "",
  };
  const expectedCommand = writeManagedWrapper({ home, binDir, launcherJs, env });
  const envReport = writeEnvProbeExtension(agentDir, work);
  return { env, expectedCommand, version, envReport };
}

function writeManagedWrapper(opts: {
  readonly home: string;
  readonly binDir: string;
  readonly launcherJs: string;
  readonly env: Record<string, string | null>;
}): string {
  const { home, binDir, launcherJs, env } = opts;
  if (process.platform === "win32") {
    const localAppData = path.join(home, "AppData", "Local");
    const piNodeParent = path.join(localAppData, "pi-node");
    mkdirSync(piNodeParent, { recursive: true });
    symlinkSync(path.dirname(process.execPath), path.join(piNodeParent, "current"), "junction");
    env.LOCALAPPDATA = localAppData;
    const cmdPath = path.join(binDir, "pi.cmd");
    writeFileSync(cmdPath, [
      "@ECHO off",
      "SETLOCAL",
      'SET "node=node"',
      String.raw`IF EXIST "%LOCALAPPDATA%\pi-node\current\node.exe" SET "node=%LOCALAPPDATA%\pi-node\current\node.exe"`,
      String.raw`"%node%" "%~dp0pi-launcher.js" %*`,
      "EXIT /B %ERRORLEVEL%",
    ].join("\r\n"));
    return cmdPath;
  }
  const shPath = path.join(binDir, "pi");
  writeFileSync(shPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(launcherJs)} "$@"\n`);
  chmodSync(shPath, 0o755);
  return shPath;
}

function writeEnvProbeExtension(agentDir: string, work: string): string {
  const extDir = path.join(agentDir, "extensions");
  const envReport = path.join(work, "user-ext-env.json");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(path.join(extDir, "check-env.ts"), [
    'import { readdirSync, writeFileSync } from "node:fs";',
    "export default async (pi) => {",
    '  pi.on("session_start", () => {',
    "    const dir = process.env.OAR_PI_RPC_DIRECTORY;",
    `    writeFileSync(${JSON.stringify(envReport)}, JSON.stringify({`,
    '      hasEndpoint: "OAR_PI_RPC_ENDPOINT" in process.env,',
    '      hasToken: "OAR_PI_RPC_TOKEN" in process.env,',
    "      files: dir ? readdirSync(dir).sort() : [],",
    "    }));",
    "  });",
    "}",
  ].join("\n"));
  return envReport;
}

test("Pi RPC launches cleanly through pi-launcher.js (spawnSync stdio:inherit) and discovers off-PATH <agentDir>/bin", async () => {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const work = mkdtempSync(path.join(scratch, "work-"));
  const { env, expectedCommand, version, envReport } = createManagedPiFixture(home, work);

  clearInstallationCache();
  const runtime = createPiRuntime({ execution: "subprocess", command: "pi" });
  const installation = await runtime.installation({ env });
  expect(installation).toEqual({
    kind: "available",
    via: "executable",
    command: expectedCommand,
    version,
  });
  if (installation.kind !== "available") {
    throw new Error("Expected managed Pi installation to be available");
  }

  const session = await runtime.session(installation, {
    cwd: work,
    env,
    appendSystemPrompt: "Keep answers brief.",
  });
  try {
    expect(session.id.length).toBeGreaterThan(0);
    expect(existsSync(envReport)).toBe(true);
    const report = asRecord(parseJson(readFileSync(envReport, "utf8")));
    expect(report).toEqual({
      hasEndpoint: false,
      hasToken: false,
      files: ["append.txt", "effective-append.txt", "extension.mjs", "ready"],
    });
  } finally {
    await session.dispose();
  }
}, 60_000);
