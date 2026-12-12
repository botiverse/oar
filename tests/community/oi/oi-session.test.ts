import assert from "node:assert/strict";
import { RequestError } from "../../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { createOiRuntime } from "../../../packages/oar/src/community/oi/index.js";
import { oiFailureOutcome } from "../../../packages/oar/src/community/oi/failure.js";
import { acpFailureOutcome } from "../../../packages/oar/src/shared/acp/failure.js";
import { oiInstallMethod } from "../../../packages/oar/src/community/oi/install.js";
import { oiInstallation, oiInstalledExecutableCandidates, readOiVersion } from "../../../packages/oar/src/community/oi/installation.js";
import { oiAcpProfile, oiRpcArgs } from "../../../packages/oar/src/community/oi/session.js";

// Shapes below are from oi 0.1.22 (egoist/oi, read-only) and `oi rpc`
// against a scripted OpenAI-compatible provider, probed 2026-12-10.

test("the version reader takes `oi --version` output", () => {
  assert.equal(readOiVersion("oi 0.1.22\n"), "0.1.22");
  assert.equal(readOiVersion("oi 0.2.0-rc.1\n"), "0.2.0-rc.1");
  assert.equal(readOiVersion("0.1.22\n"), undefined);
});

// A fake `oi`: `rpc --help` prints oi's usage with the ACP agent and --no-save unless `withRpc` is false.
function fakeOi(dir: string, withRpc = true): string {
  const command = path.join(dir, "oi");
  writeFileSync(command, `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "--version") { console.log("oi 0.1.22"); process.exit(0); }
if (args === "rpc --help") {
  console.log(${withRpc} ? "usage:\\n  oi rpc                JSON-RPC 2.0 (ACP) agent over stdio\\n\\noptions:\\n  --no-save             keep the session in memory" : "usage:\\n  oi [prompt]");
  process.exit(0);
}
console.error("unknown command");
process.exit(2);
`);
  chmodSync(command, 0o755);
  return command;
}

test.skipIf(process.platform === "win32")("the installer's ~/.local/bin/oi is found when that folder is not on PATH, and a build without the ACP agent is not usable", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "oar-oi-home-"));
  try {
    const bin = path.join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const command = fakeOi(bin);
    const env = { HOME: home, PATH: "", OAR_OI_BIN: null, OI_INSTALL_DIR: null };
    expect(await oiInstallation({ env })).toEqual({ kind: "available", via: "executable", command, version: "0.1.22" });
    fakeOi(bin, false);
    expect(await oiInstallation({ env })).toMatchObject({ kind: "unsupported" });
    expect(await oiInstallation({ env: { ...env, HOME: path.join(home, "elsewhere") } })).toEqual({ kind: "not_found" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the installers' executable follows OI_INSTALL_DIR, then ~/.local/bin, or %LOCALAPPDATA%\\Programs\\oi on Windows", () => {
  assert.deepEqual(oiInstalledExecutableCandidates("linux", "/home/u", {}), ["/home/u/.local/bin/oi"]);
  assert.deepEqual(oiInstalledExecutableCandidates("darwin", "/Users/u", { OI_INSTALL_DIR: "/opt/oi" }), ["/opt/oi/oi", "/Users/u/.local/bin/oi"]);
  assert.deepEqual(oiInstalledExecutableCandidates("win32", String.raw`C:\Users\u`, { LOCALAPPDATA: String.raw`D:\Local` }), [String.raw`D:\Local\Programs\oi\oi.exe`]);
  assert.deepEqual(oiInstalledExecutableCandidates("win32", String.raw`C:\Users\u`, {}), [String.raw`C:\Users\u\AppData\Local\Programs\oi\oi.exe`]);
});

test("the install is oi's documented install script", () => {
  assert.equal(oiInstallMethod.line, "curl -fsSL https://oi.egoist.dev/install.sh | sh");
  assert.equal(oiInstallMethod.source, "https://github.com/egoist/oi/blob/main/docs/getting-started.md");
});

test("oi runs in yolo mode for this process only, unless the host keeps oi's own mode; ephemeral is --no-save", () => {
  assert.deepEqual(oiRpcArgs({ cwd: "/w" }), ["rpc", "--yolo"]);
  assert.deepEqual(oiRpcArgs({ cwd: "/w", nativePermissions: "inherit" }), ["rpc"]);
  assert.deepEqual(oiRpcArgs({ cwd: "/w", ephemeral: true }), ["rpc", "--yolo", "--no-save"]);
  assert.deepEqual(oiRpcArgs({ cwd: "/w", ephemeral: false }), ["rpc", "--yolo"]);
});

test("effort is refused because oi fits it to the model without saying so; an ephemeral session cannot resume", () => {
  const validate = (options: Parameters<NonNullable<typeof oiAcpProfile.validateOptions>>[0]): void => { oiAcpProfile.validateOptions?.(options); };
  expect(() => { validate({ cwd: "/w", effort: "high" }); }).toThrow(UnsupportedOptionError);
  expect(() => { validate({ cwd: "/w", ephemeral: true, resume: "s1" }); }).toThrow(UnsupportedOptionError);
  validate({ cwd: "/w", ephemeral: true });
  validate({ cwd: "/w", resume: "s1" });
  for (const refused of [{ systemPrompt: "x" }, { appendSystemPrompt: "x" }, { launchArgs: ["--x"] }, { fork: {} }, { maxTokens: 10 }]) {
    expect(() => { validate({ cwd: "/w", ...refused }); }).toThrow(UnsupportedOptionError);
  }
});

test("a missing session is oi's -32002 unknown or inactive session", () => {
  assert.equal(oiAcpProfile.isResumeNotFound?.({ code: -32_002, message: "unknown or inactive session" }), true);
  assert.equal(oiAcpProfile.isResumeNotFound?.({ code: -32_602, message: "invalid params" }), false);
});

// A failed prompt as oi answers it, read the way a session reads it.
function failed(message: string, code = -32_603): ReturnType<typeof acpFailureOutcome> {
  return acpFailureOutcome(new RequestError(code, message), [], oiAcpProfile.failureOutcome);
}

test("a failed turn is -32603 HTTP <status>: <message>, classified by the status", () => {
  expect(failed("HTTP 400: mock upstream failure")).toEqual({ kind: "failed", failure: "invalid_request", reason: "HTTP 400: mock upstream failure", status: 400 });
  expect(failed("HTTP 401: invalid api key")).toMatchObject({ failure: "auth", status: 401 });
  expect(failed("HTTP 429: slow down")).toMatchObject({ failure: "rate_limited", status: 429 });
  expect(failed("HTTP 503: unavailable")).toMatchObject({ failure: "overloaded", status: 503 });
  expect(failed("HTTP 500: upstream exploded")).toMatchObject({ failure: "provider", status: 500 });
});

test("the provider's message names a more precise class than its status when it can", () => {
  expect(failed("HTTP 400: This model's maximum context length is 32768 tokens. However, your messages resulted in 40000 tokens.")).toMatchObject({ failure: "input_too_large", status: 400 });
  expect(failed("HTTP 429: You exceeded your current quota, please check your plan and billing details")).toMatchObject({ failure: "quota", status: 429 });
});

test("oi's own words classify a turn without a provider status; other codes are left to the shared rules", () => {
  expect(failed("no model configured")).toMatchObject({ kind: "failed", reason: "no model configured" });
  expect(failed("no model configured")).not.toHaveProperty("status");
  assert.equal(oiFailureOutcome(new RequestError(-32_002, "unknown or inactive session"), []), null);
});

test("the runtime is a community ACP runtime over a process that does not steer", () => {
  const rt = createOiRuntime();
  assert.equal(rt.id, "oi");
  assert.equal(rt.brand.name, "oi");
  assert.equal(rt.refusedSessionOptions.nativePermissions, undefined);
  assert.equal(rt.refusedSessionOptions.ephemeral, undefined);
  assert.equal(typeof rt.refusedSessionOptions.appendSystemPrompt, "string");
  assert.equal(typeof rt.refusedSessionOptions.fork, "string");
});

test("the brand is the distributed asset, inline, on its own dark tile", () => {
  const { brand } = createOiRuntime();
  assert.ok(brand.icon?.startsWith("data:image/svg+xml,") === true);
  const inline = decodeURIComponent(brand.icon.slice("data:image/svg+xml,".length));
  assert.equal(inline, readFileSync(new URL("../../../packages/oar/assets/brands/oi.svg", import.meta.url), "utf8"));
  assert.doesNotMatch(inline, /currentColor|<script|<foreignObject|\son\w+=|(?:href|src)=/iu);
  assert.equal(brand.icons, undefined);
});
