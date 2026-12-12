import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import { minimaxCodeInstallMethod } from "../../../packages/oar/src/community/minimax-code/install.js";
import { minimaxCodeInstallation, minimaxCodeInstalledExecutableCandidates, readMinimaxCodeVersion } from "../../../packages/oar/src/community/minimax-code/installation.js";
import { minimaxCodeAcpProfile } from "../../../packages/oar/src/community/minimax-code/session.js";

// Shapes below are from mcode 0.8.5 with @agentclientprotocol/sdk 1.3.0
// (MiniMax-AI/minimax-code, read-only).

test("the version reader takes `mcode --version` output", () => {
  assert.equal(readMinimaxCodeVersion("0.8.5\n"), "0.8.5");
  assert.equal(readMinimaxCodeVersion("0.8.5-beta.1\n"), "0.8.5-beta.1");
  assert.equal(readMinimaxCodeVersion("garbage\n"), undefined);
});

// A fake `mcode`: `acp --help` describes the ACP server unless `withAcp` is false.
function fakeMcode(dir: string, withAcp = true): string {
  const command = path.join(dir, "mcode");
  writeFileSync(command, `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "--version") { console.log("0.8.5"); process.exit(0); }
if (args === "acp --help" && ${withAcp}) { console.log(" Run MiniMax Code as an Agent Client Protocol server over stdio"); process.exit(0); }
console.error("unknown command");
process.exit(2);
`);
  chmodSync(command, 0o755);
  return command;
}

test.skipIf(process.platform === "win32")("the installer's ~/.minimax-code/bin/mcode is found when that folder is not on PATH, and a build without the acp command is not usable", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "oar-minimax-home-"));
  try {
    const bin = path.join(home, ".minimax-code", "bin");
    mkdirSync(bin, { recursive: true });
    const command = fakeMcode(bin);
    expect(await minimaxCodeInstallation({ env: { HOME: home, PATH: "", OAR_MINIMAX_CODE_BIN: null, MCODE_INSTALL_DIR: null } })).toEqual({ kind: "available", via: "executable", command, version: "0.8.5" });
    fakeMcode(bin, false);
    expect(await minimaxCodeInstallation({ env: { HOME: home, PATH: "", OAR_MINIMAX_CODE_BIN: null, MCODE_INSTALL_DIR: null } })).toMatchObject({ kind: "unsupported" });
    expect(await minimaxCodeInstallation({ env: { HOME: path.join(home, "elsewhere"), PATH: "", OAR_MINIMAX_CODE_BIN: null, MCODE_INSTALL_DIR: null } })).toEqual({ kind: "not_found" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the installer launchers follow MCODE_INSTALL_DIR, then the default directory, per platform", () => {
  assert.deepEqual(minimaxCodeInstalledExecutableCandidates("linux", "/home/u", {}), ["/home/u/.minimax-code/bin/mcode"]);
  assert.deepEqual(minimaxCodeInstalledExecutableCandidates("darwin", "/Users/u", { MCODE_INSTALL_DIR: "/opt/mcode" }), ["/opt/mcode/bin/mcode", "/Users/u/.minimax-code/bin/mcode"]);
  assert.deepEqual(minimaxCodeInstalledExecutableCandidates("win32", "C:\\Users\\u", {}), ["C:\\Users\\u\\.minimax-code\\mcode.cmd"]);
  assert.deepEqual(minimaxCodeInstalledExecutableCandidates("win32", "C:\\Users\\u", { mcode_install_dir: "D:\\mcode" }), ["D:\\mcode\\mcode.cmd", "C:\\Users\\u\\.minimax-code\\mcode.cmd"]);
});

test("the install is the documented npm package", () => {
  assert.equal(minimaxCodeInstallMethod.packageName, "@minimax-ai/code");
  assert.equal(minimaxCodeInstallMethod.source, "https://agent.minimax.io/docs/cli/quick-start");
  assert.equal(minimaxCodeInstallMethod.ignoreScripts, undefined);
});

test("launchArgs and fork are refused before mcode starts; a profile rides MINIMAX_PROFILE", () => {
  expect(() => { minimaxCodeAcpProfile.validateOptions?.({ cwd: "/w", launchArgs: ["--profile", "global"] }); }).toThrow(UnsupportedOptionError);
  expect(() => { minimaxCodeAcpProfile.validateOptions?.({ cwd: "/w", fork: {} }); }).toThrow(UnsupportedOptionError);
  minimaxCodeAcpProfile.validateOptions?.({ cwd: "/w", env: { MINIMAX_PROFILE: "global" } });
});

test("the runtime is a community ACP runtime over a process", () => {
  const rt = createMiniMaxCodeRuntime();
  assert.equal(rt.id, "minimax-code");
  assert.equal(rt.brand.name, "MiniMax Code");
  assert.equal(typeof rt.refusedSessionOptions?.launchArgs, "string");
  expect(rt.refusedSessionOptions?.appendSystemPrompt).toBeUndefined();
  expect(rt.resumedSessionOptions?.appendSystemPrompt).toEqual({ provided: "immediate", omitted: "default" });
  expect(() => { minimaxCodeAcpProfile.validateOptions?.({ cwd: "/w", appendSystemPrompt: "  " }); }).toThrow(UnsupportedOptionError);
  assert.equal(typeof rt.refusedSessionOptions?.systemPrompt, "string");
  assert.equal(typeof rt.refusedSessionOptions?.fork, "string");
  assert.equal(typeof rt.installation, "function");
  assert.equal(typeof rt.install, "function");
});

test("the brand is the distributed asset, inline", async () => {
  const { readFileSync } = await import("node:fs");
  const brand = createMiniMaxCodeRuntime().brand;
  assert.ok(brand.icon?.startsWith("data:image/svg+xml,") === true);
  const svg = decodeURIComponent(brand.icon.slice("data:image/svg+xml,".length));
  assert.equal(svg, readFileSync(new URL("../../../packages/oar/assets/brands/minimax-code.svg", import.meta.url), "utf8"));
  assert.doesNotMatch(svg, /currentColor|<script|<foreignObject|\son\w+=|(?:href|src)=/iu);
});
