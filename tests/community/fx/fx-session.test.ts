import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import type { Frame } from "../../../packages/oar/src/contracts/records.js";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { createFxRuntime } from "../../../packages/oar/src/community/fx/index.js";
import { fxPromptOutcome, fxPromptTokenUsage } from "../../../packages/oar/src/community/fx/failure.js";
import { fxInstallMethod } from "../../../packages/oar/src/community/fx/install.js";
import { fxInstallation, fxInstalledExecutableCandidates, readFxVersion } from "../../../packages/oar/src/community/fx/installation.js";
import { fxAcpArgs, fxAcpProfile } from "../../../packages/oar/src/community/fx/session.js";

// Shapes below are from fx 0.0.20 (vercel-labs/fx, read-only) and `fx acp`
// against a scripted OpenAI-compatible provider, probed 2026-12-10.

test("the version reader takes `fx --version` output", () => {
  assert.equal(readFxVersion("0.0.20\n"), "0.0.20");
  assert.equal(readFxVersion("0.0.21-dev.3\n"), "0.0.21-dev.3");
  assert.equal(readFxVersion("fx 0.0.20\n"), undefined);
});

// A fake `fx`: `acp --help` describes the ACP server and its permission flag unless `withAcp` is false.
function fakeFx(dir: string, withAcp = true): string {
  const command = path.join(dir, "fx");
  writeFileSync(command, `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "--version") { console.log("0.0.20"); process.exit(0); }
if (args === "acp --help" && ${withAcp}) { console.log("fx acp\\n\\nStart an ACP server over stdio\\n\\nOptions:\\n  --permission-mode <mode>  Set the permission mode"); process.exit(0); }
console.error("unknown command");
process.exit(2);
`);
  chmodSync(command, 0o755);
  return command;
}

test.skipIf(process.platform === "win32")("the installer's ~/.local/bin/fx is found when that folder is not on PATH, and a build without the ACP server is not usable", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "oar-fx-home-"));
  try {
    const bin = path.join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const command = fakeFx(bin);
    const env = { HOME: home, PATH: "", OAR_FX_BIN: null, FX_INSTALL_DIR: null };
    expect(await fxInstallation({ env })).toEqual({ kind: "available", via: "executable", command, version: "0.0.20" });
    fakeFx(bin, false);
    expect(await fxInstallation({ env })).toMatchObject({ kind: "unsupported" });
    expect(await fxInstallation({ env: { ...env, HOME: path.join(home, "elsewhere") } })).toEqual({ kind: "not_found" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the installer's executable follows FX_INSTALL_DIR, then ~/.local/bin; Windows has none", () => {
  assert.deepEqual(fxInstalledExecutableCandidates("linux", "/home/u", {}), ["/home/u/.local/bin/fx"]);
  assert.deepEqual(fxInstalledExecutableCandidates("darwin", "/Users/u", { FX_INSTALL_DIR: "/opt/fx" }), ["/opt/fx/fx", "/Users/u/.local/bin/fx"]);
  assert.deepEqual(fxInstalledExecutableCandidates("win32", String.raw`C:\Users\u`, {}), []);
});

test("the install is fx's documented setup script", () => {
  assert.equal(fxInstallMethod.line, "curl -fsSL https://fx.sh/setup.sh | bash");
  assert.equal(fxInstallMethod.source, "https://fx.sh/docs/getting-started/installation");
});

test("fx runs in full access for this process only, unless the host keeps fx's own permission mode", () => {
  assert.deepEqual(fxAcpArgs({ cwd: "/w" }), ["acp", "--permission-mode", "full-access"]);
  assert.deepEqual(fxAcpArgs({ cwd: "/w", nativePermissions: "inherit" }), ["acp"]);
});

test("appended instructions ride _meta.fx.systemPrompt on session/new and are refused on resume", () => {
  const initialized = {};
  assert.deepEqual(fxAcpProfile.sessionMeta?.({ cwd: "/w", appendSystemPrompt: "Be brief." }, initialized), { fx: { systemPrompt: [{ type: "text", text: "Be brief." }] } });
  assert.equal(fxAcpProfile.sessionMeta?.({ cwd: "/w" }, initialized), undefined);
  expect(() => { fxAcpProfile.validateOptions?.({ cwd: "/w", resume: "s1", appendSystemPrompt: "Be brief." }); }).toThrow(UnsupportedOptionError);
  expect(() => { fxAcpProfile.validateOptions?.({ cwd: "/w", appendSystemPrompt: "  " }); }).toThrow(UnsupportedOptionError);
  fxAcpProfile.validateOptions?.({ cwd: "/w", resume: "s1" });
  for (const refused of [{ systemPrompt: "x" }, { launchArgs: ["--x"] }, { fork: {} }, { additionalDirectories: ["/d"] }]) {
    expect(() => { fxAcpProfile.validateOptions?.({ cwd: "/w", ...refused }); }).toThrow(UnsupportedOptionError);
  }
});

test("steering is fx's own prompt flag, present only when initialize advertises it", () => {
  assert.deepEqual(fxAcpProfile.steerParams?.("focus"), { _meta: { fx: { steer: true } } });
  assert.equal(fxAcpProfile.steerParamsAdvertised?.({ agentCapabilities: { _meta: { fx: { steering: true, historyPages: true } } } }), true);
  assert.equal(fxAcpProfile.steerParamsAdvertised?.({ agentCapabilities: {} }), false);
});

test("a missing session is fx's -32602 Session not found", () => {
  assert.equal(fxAcpProfile.isResumeNotFound?.({ code: -32_602, message: "Session not found" }), true);
  assert.equal(fxAcpProfile.isResumeNotFound?.({ code: -32_602, message: "systemPrompt must be an array of content blocks" }), false);
});

test("prompt usage: inputTokens already counts cache reads and writes, outputTokens counts reasoning", () => {
  assert.deepEqual(fxPromptTokenUsage({ stopReason: "end_turn", usage: { inputTokens: 4661, outputTokens: 23 } }), { input: 4661, output: 23 });
  assert.deepEqual(fxPromptTokenUsage({ usage: { inputTokens: 123, outputTokens: 9, cacheReadTokens: 100, cacheWriteTokens: 20, reasoningTokens: 7 } }),
    { input: 123, output: 9, cacheRead: 100, cacheWrite: 20, reasoning: 7 });
  assert.deepEqual(fxPromptTokenUsage({ usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 11, reasoningTokens: 3 } }), { input: 10, output: 2 });
  assert.equal(fxPromptTokenUsage({ stopReason: "refusal", usage: {} }), null);
});

let seq = 0;
function frame(type: string, native: unknown, text?: string): Frame {
  seq += 1;
  return { kind: "frame", sessionId: "s", agentPath: [], seq, receivedAt: seq, body: { type, native, events: text === undefined ? [] : [{ kind: "text_delta", text }] } };
}
function chunk(messageId: string, text: string): Frame {
  return frame("agent_message_chunk", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } }, text);
}

test("fx's refusal is a failed turn: a provider's HTTP status classifies it from fx's last message", () => {
  const body = JSON.stringify({ error: { message: "mock upstream failure", type: "server_error", param: null, code: null } });
  const turn = [chunk("m1", "Let me "), chunk("m1", "check."), chunk("m2", `HTTP 400: ${body}`)];
  expect(fxPromptOutcome({ stopReason: "refusal", usage: {} }, () => turn)).toEqual({ kind: "failed", failure: "provider", reason: `HTTP 400: ${body}`, status: 400 });
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [chunk("m3", "HTTP 429: slow down")])).toMatchObject({ failure: "rate_limited", status: 429 });
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [chunk("m4", "HTTP 401")])).toMatchObject({ failure: "auth", status: 401 });
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [chunk("m5", "HTTP 503: unavailable")])).toMatchObject({ failure: "overloaded", status: 503 });
});

test("fx's content-filter block is the model refusing; no message leaves the class unknown", () => {
  const filter = "Blocked by the content filter. Change your request and send it again.";
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [chunk("m1", filter)])).toEqual({ kind: "failed", failure: "model_refused", reason: filter });
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [])).toMatchObject({ kind: "failed", failure: "unknown" });
  // A message a tool call followed is not the turn's last word.
  expect(fxPromptOutcome({ stopReason: "refusal" }, () => [chunk("m1", "HTTP 429: x"), frame("tool_call", {})])).toMatchObject({ failure: "unknown" });
  assert.equal(fxPromptOutcome({ stopReason: "end_turn" }, () => [chunk("m1", "HTTP 400: x")]), null);
});

test("the runtime is a community ACP runtime over a process that steers", () => {
  const rt = createFxRuntime();
  assert.equal(rt.id, "fx");
  assert.equal(rt.brand.name, "fx");
  assert.equal(rt.refusedSessionOptions.nativePermissions, undefined);
  assert.equal(rt.refusedSessionOptions.appendSystemPrompt, undefined);
  assert.equal(typeof rt.refusedSessionOptions.systemPrompt, "string");
  assert.equal(typeof rt.refusedSessionOptions.fork, "string");
});

function svg(uri: string | null | undefined): string {
  assert.ok(uri?.startsWith("data:image/svg+xml,") === true);
  return decodeURIComponent(uri.slice("data:image/svg+xml,".length));
}
function asset(file: string): string {
  return readFileSync(new URL(`../../../packages/oar/assets/brands/${file}`, import.meta.url), "utf8");
}

test("the brand is the distributed assets, inline, black on light and white on dark", () => {
  const { brand } = createFxRuntime();
  assert.equal(svg(brand.icon), asset("fx.svg"));
  assert.equal(svg(brand.icons?.light), asset("fx-on-light.svg"));
  assert.equal(svg(brand.icons?.dark), asset("fx-on-dark.svg"));
  for (const variant of [brand.icon, brand.icons?.light, brand.icons?.dark]) {
    assert.doesNotMatch(svg(variant), /currentColor|<script|<foreignObject|\son\w+=|(?:href|src)=/iu);
  }
});
