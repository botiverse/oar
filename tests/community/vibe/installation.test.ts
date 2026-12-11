/* oxlint-disable eslint/max-statements -- One fixture script, written once. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  readVibeVersion,
  vibeInstalledExecutableCandidates,
  vibeInstallation,
  vibeToolBinDirectories,
} from "../../../packages/oar/src/community/vibe/installation.js";
import { vibeInstallMethod } from "../../../packages/oar/src/community/vibe/install.js";

const tempDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A `vibe-acp` stand-in in `directory`: `--version` and `--help` only, as the probe measured them. */
function writeVibeAcpFixture(directory: string, options: { readonly help?: string; readonly version?: string } = {}): string {
  mkdirSync(directory, { recursive: true });
  const script = path.join(directory, "vibe-acp-fixture.mjs");
  const help = options.help ?? "usage: vibe-acp [-h] [-v] [--setup]\n\nRun Mistral Vibe in ACP mode\n";
  const version = options.version ?? "vibe-acp 3.2.1\n";
  writeFileSync(script, [
    "const args = process.argv.slice(2);",
    `if (args[0] === '--help') { process.stdout.write(${JSON.stringify(help)}); process.exit(0); }`,
    `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(version)}); process.exit(0); }`,
    "process.exit(2);",
  ].join("\n"));
  if (process.platform === "win32") {
    const cmd = path.join(directory, "vibe-acp.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = path.join(directory, "vibe-acp");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  vi.unstubAllEnvs();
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

test("tool bin directories follow uv: UV_TOOL_BIN_DIR, XDG_BIN_HOME, $XDG_DATA_HOME/../bin, then ~/.local/bin", () => {
  // Root-relative, without a drive: on Windows the result must not gain the runner's drive.
  const home = path.join(path.sep, "home", "person");
  const local = path.join(home, ".local", "bin");
  const xdgBin = path.join(path.sep, "xdg", "bin");
  const xdgData = path.join(path.sep, "xdg", "share", "deep");
  const besideData = path.join(path.sep, "xdg", "share", "bin");
  expect(vibeToolBinDirectories({}, home)).toEqual([local]);
  // uv's default for XDG_BIN_HOME: the XDG spec's $XDG_DATA_HOME/../bin.
  expect(vibeToolBinDirectories({ XDG_DATA_HOME: xdgData }, home)).toEqual([besideData, local]);
  expect(vibeToolBinDirectories({ XDG_BIN_HOME: xdgBin }, home)).toEqual([xdgBin, local]);
  // Every directory some uv release may have chosen stays a candidate, uv's own first.
  expect(vibeToolBinDirectories({ XDG_DATA_HOME: xdgData, XDG_BIN_HOME: xdgBin }, home)).toEqual([xdgBin, besideData, local]);
  expect(vibeToolBinDirectories({ UV_TOOL_BIN_DIR: path.join(path.sep, "uv-bin"), XDG_BIN_HOME: xdgBin, XDG_DATA_HOME: xdgData }, home))
    .toEqual([path.join(path.sep, "uv-bin"), xdgBin, besideData, local]);
  // An empty variable is an unset one, and a directory is listed once.
  expect(vibeToolBinDirectories({ UV_TOOL_BIN_DIR: "", XDG_BIN_HOME: "", XDG_DATA_HOME: "" }, home)).toEqual([local]);
  expect(vibeToolBinDirectories({ XDG_DATA_HOME: path.join(home, ".local", "share") }, home)).toEqual([local]);
});

test("fallback candidates are vibe-acp in each tool bin directory", () => {
  const home = path.join(path.sep, "home", "person");
  // The home is read from USERPROFILE on Windows, so both name the scratch one.
  expect(vibeInstalledExecutableCandidates({ HOME: home, USERPROFILE: home, XDG_BIN_HOME: path.join(path.sep, "xdg-bin") })).toEqual([
    path.join(path.sep, "xdg-bin", "vibe-acp"),
    path.join(path.sep, "xdg-bin", "vibe-acp.exe"),
    path.join(home, ".local", "bin", "vibe-acp"),
    path.join(home, ".local", "bin", "vibe-acp.exe"),
  ]);
});

test.skipIf(process.platform === "win32")("vibe-acp is found where uv put it when that directory is not on PATH, uv's first directory winning", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "oar-vibe-installation-home-"));
  tempDirs.push(home);
  const local = writeVibeAcpFixture(path.join(home, ".local", "bin"));
  const xdgBin = path.join(home, "xdg-bin");
  const xdg = writeVibeAcpFixture(xdgBin);
  const xdgData = path.join(home, "xdg-data");
  const byData = writeVibeAcpFixture(path.join(xdgData, "..", "bin"));
  // The session environment inherits the host's, so the uv variables are removed first.
  const base = { HOME: home, PATH: "", OAR_VIBE_BIN: null, UV_TOOL_BIN_DIR: null, XDG_BIN_HOME: null, XDG_DATA_HOME: null } as const;
  const installation = async (env: Readonly<Record<string, string | null>>): Promise<unknown> => vibeInstallation({ env: { ...base, ...env } });
  expect(await installation({})).toMatchObject({ kind: "available", via: "executable", command: local, version: "3.2.1" });
  expect(await installation({ XDG_DATA_HOME: xdgData })).toMatchObject({ kind: "available", command: byData });
  expect(await installation({ XDG_DATA_HOME: xdgData, XDG_BIN_HOME: xdgBin })).toMatchObject({ kind: "available", command: xdg });
  expect(await installation({ XDG_BIN_HOME: xdgBin, UV_TOOL_BIN_DIR: path.join(home, "nowhere") })).toMatchObject({ kind: "available", command: xdg });
  // A host without a home directory there finds nothing to fall back to.
  expect(await installation({ HOME: path.join(home, "elsewhere") })).toEqual({ kind: "not_found" });
});

test("the install plan writes uv's tool bin directory, following the same variables as the probe", () => {
  const home = homedir();
  for (const name of ["UV_TOOL_BIN_DIR", "XDG_BIN_HOME", "XDG_DATA_HOME"]) { vi.stubEnv(name, ""); }
  expect(vibeInstallMethod.writes()).toEqual([
    path.join(home, ".local", "bin"),
    path.join(home, ".local", "share", "uv", "tools", "mistral-vibe"),
    path.join(home, ".local", "share", "uv", "python"),
  ]);
  vi.stubEnv("XDG_BIN_HOME", path.join(path.sep, "xdg-bin"));
  expect(vibeInstallMethod.writes().slice(0, 2)).toEqual([path.join(path.sep, "xdg-bin"), path.join(home, ".local", "bin")]);
  vi.stubEnv("UV_TOOL_BIN_DIR", path.join(path.sep, "uv-bin"));
  expect(vibeInstallMethod.writes()[0]).toBe(path.join(path.sep, "uv-bin"));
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
