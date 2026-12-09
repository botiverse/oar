/* oxlint-disable eslint/max-statements -- One fixture script, written once. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  readVibeVersion,
  vibeInstalledExecutableCandidates,
  vibeInstallation,
} from "../../packages/oar/src/runtimes/vibe/installation.js";

const tempDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A `vibe-acp` stand-in: `--version` and `--help` only, as the probe measured them. */
function writeVibeAcpFixture(dir: string, options: { readonly help?: string; readonly version?: string } = {}): string {
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, "vibe-acp-fixture.mjs");
  const help = options.help ?? "usage: vibe-acp [-h] [-v] [--setup]\n\nRun Mistral Vibe in ACP mode\n";
  const version = options.version ?? "vibe-acp 3.2.1\n";
  writeFileSync(script, [
    "const args = process.argv.slice(2);",
    `if (args[0] === '--help') { process.stdout.write(${JSON.stringify(help)}); process.exit(0); }`,
    `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(version)}); process.exit(0); }`,
    "process.exit(2);",
  ].join("\n"));
  if (process.platform === "win32") {
    const cmd = path.join(binDir, "vibe-acp.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = path.join(binDir, "vibe-acp");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads the version from `vibe-acp --version`", () => {
  expect(readVibeVersion("vibe-acp 3.2.1\n")).toBe("3.2.1");
  expect(readVibeVersion("vibe-acp 3.2.1-rc.2")).toBe("3.2.1-rc.2");
  // The `vibe` command's own line is not this probe's version.
  expect(readVibeVersion("vibe 3.2.1\n")).toBeUndefined();
  expect(readVibeVersion("vibe-acp 3.2\n")).toBeUndefined();
  expect(readVibeVersion("")).toBeUndefined();
});

test("fallback candidates are uv's tool bin directory", () => {
  expect(vibeInstalledExecutableCandidates("/home/person")).toEqual([
    "/home/person/.local/bin/vibe-acp",
    "/home/person/.local/bin/vibe-acp.exe",
  ]);
});

test("an installed vibe-acp is available with its version", async () => {
  const command = writeVibeAcpFixture(makeScratchDir("oar-vibe-installation-"));
  const installation = await vibeInstallation({ env: { OAR_VIBE_BIN: command } });
  expect(installation).toMatchObject({ kind: "available", via: "executable", command, version: "3.2.1" });
});

test("a binary that is not Mistral Vibe ACP is not accepted", async () => {
  const command = writeVibeAcpFixture(makeScratchDir("oar-vibe-installation-wrong-"), {
    help: "usage: something-else\n",
  });
  const installation = await vibeInstallation({ env: { OAR_VIBE_BIN: command } });
  expect(installation).toMatchObject({ kind: "unsupported", code: "unrecognized_executable" });
});

test("a pinned override that is missing is not silently replaced", async () => {
  const missing = path.join(makeScratchDir("oar-vibe-installation-missing-"), "nope", "vibe-acp");
  const installation = await vibeInstallation({ env: { OAR_VIBE_BIN: missing } });
  expect(installation.kind).toBe("not_found");
});
