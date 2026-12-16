import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { ResumeCwdError } from "../../../packages/oar/src/contracts/resume-cwd-error.js";
import { RuntimeFailureError } from "../../../packages/oar/src/contracts/runtime-failure-error.js";
import { SessionNotFoundError } from "../../../packages/oar/src/contracts/session-not-found-error.js";
import type { Session, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createVibeRuntime } from "../../../packages/oar/src/community/vibe/index.js";
import { vibeAcpProfile } from "../../../packages/oar/src/community/vibe/session.js";
import { awaitTurnEnd, promptAndWait } from "../../../packages/oar/src/observe/turns.js";
import { acpSession } from "../../../packages/oar/src/shared/acp/session.js";
import { describe } from "../../../tests/fixtures/acp-session-support.js";

// Wire shapes below are from vibe-acp 3.2.1 (experiments/vibe-acp/README.md), replayed by fake-acp-vibe.mjs.

const tempDirs: string[] = [];
const fakeVibeScript = fileURLToPath(new URL("../../../tests/fixtures/fake-acp-vibe.mjs", import.meta.url));
const startFakeVibe = acpSession({ ...vibeAcpProfile, args: () => [fakeVibeScript, "acp"] });
const fakeExecutable = { kind: "available", via: "executable", command: process.execPath } as const;

function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/** What the fake agent reads from its environment: its call log, the cwd it lists for the session, and its switches. */
interface FakeEnv extends Readonly<Record<string, string>> {
  readonly FAKE_VIBE_CALL_LOG: string;
  readonly FAKE_VIBE_SESSION_CWD: string;
}
type FakeOptions = SessionOptions & { readonly env: FakeEnv };

/** Options for the fake agent: a scratch cwd it lists for the session, a call log, and the agent's switches. */
function fakeOptions(switches: Readonly<Record<string, string>> = {}, extra: Partial<SessionOptions> = {}): FakeOptions {
  const dir = scratchDir("oar-vibe-fake-");
  return { cwd: dir, ...extra, env: { FAKE_VIBE_CALL_LOG: path.join(dir, "calls.txt"), FAKE_VIBE_SESSION_CWD: dir, ...switches } };
}

function calls(options: FakeOptions): readonly string[] {
  return readFileSync(options.env.FAKE_VIBE_CALL_LOG, "utf8").trim().split("\n");
}

async function withSession(options: SessionOptions, check: (session: Session) => Promise<void> | void): Promise<void> {
  const session = await startFakeVibe(fakeExecutable, options);
  try {
    await check(session);
  } finally {
    await session.dispose();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vibe opens over session/new and switches the model and the thinking level through config options", async () => {
  const options = fakeOptions({}, { model: "model-b", effort: "minimal" });
  await withSession(options, async (session) => {
    expect(session.model().value).toBe("model-b");
    expect(session.effort().value).toBe("minimal");
    expect(await promptAndWait(session, "hello", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    expect(session.usage().value.total).toMatchObject({ input: 12, output: 3 });
    expect(calls(options)).toEqual([
      "initialize", "session/new", "session/set_config_option", "set:model=model-b", "session/set_config_option", "set:thinking=minimal", "session/prompt",
    ]);
    const lines = session.records().map((record) => describe(record));
    expect(lines).toContain("event session/set_config_option → model:model-b, effort:xhigh");
    expect(lines.findLast((line) => line.startsWith("event session/set_config_option"))).toBe("event session/set_config_option → model:model-b, effort:minimal");
    expect(lines.findLast((line) => line.startsWith("event agent_message_chunk"))).toBe("event agent_message_chunk → text:model:model-b thinking:minimal");
  });
  // dispose closes through the advertised session/close, which keeps the saved session.
  expect(calls(options).slice(-2)).toEqual(["session/close", "close"]);
});

test("an effort outside the target model's levels is refused before any config option is set", async () => {
  // `high` belongs to the model in effect; Vibe would echo it on model-b too (probed 3.2.1).
  const options = fakeOptions({}, { model: "model-b", effort: "high" });
  await expect(startFakeVibe(fakeExecutable, options)).rejects.toMatchObject({
    name: "UnsupportedOptionError", option: "effort", message: 'thinking "high" is outside the levels ["minimal","xhigh"] that model "model-b" advertises',
  });
  expect(calls(options)).toEqual(["initialize", "session/new"]);
  const echoed = fakeOptions({}, { model: "model-a", effort: "banana" });
  await expect(startFakeVibe(fakeExecutable, echoed)).rejects.toThrow(UnsupportedOptionError);
  expect(calls(echoed).some((line) => line.startsWith("set:"))).toBe(false);
});

test("an unknown model is model_unavailable, and a switch that reports another model is a ModelConfirmationError", async () => {
  const unknown = fakeOptions({}, { model: "nope" });
  await expect(startFakeVibe(fakeExecutable, unknown)).rejects.toMatchObject({ name: "RuntimeFailureError", failure: "model_unavailable" });
  expect(calls(unknown).at(-1)).toBe("session/set_config_option");
  const stale = fakeOptions({ FAKE_VIBE_REPORT_MODEL: "model-a" }, { model: "model-b" });
  await expect(startFakeVibe(fakeExecutable, stale)).rejects.toMatchObject({ name: "ModelConfirmationError", requested: "model-b", reported: "model-a" });
});

test("a switch whose answer reports another model is a ModelConfirmationError", async () => {
  const options = fakeOptions({ FAKE_VIBE_REPORT_MODEL: "model-a" }, { model: "model-b" });
  const stale = startFakeVibe(fakeExecutable, options);
  await expect(stale).rejects.toMatchObject({ name: "ModelConfirmationError", requested: "model-b", reported: "model-a" });
  // The level was in the target model's advertised list; the unconfirmed switch is what refused the open.
  expect(calls(options).slice(-2)).toEqual(["session/set_config_option", "set:model=model-b"]);
});

test("an open refused with Vibe's auth code is an auth failure", async () => {
  const options = fakeOptions({ FAKE_VIBE_NEW_ERROR: JSON.stringify({ code: -32_000, message: "Missing API key for mistral provider.", data: null }) });
  const refused = startFakeVibe(fakeExecutable, options);
  await expect(refused).rejects.toBeInstanceOf(RuntimeFailureError);
  await expect(refused).rejects.toMatchObject({ failure: "auth" });
});

test.each([
  ["auth", { code: -32_000, message: "Invalid API key (from env var AIMOCK_API_KEY). Please check your API key and try again.", data: null }],
  ["rate_limited", { code: -31_001, message: "Rate limit exceeded for aimock (model: model-a).", data: { provider: "aimock", model: "model-a" } }],
  ["provider", { code: -32_603, message: "Server error '500 Internal Server Error' for url 'http://127.0.0.1:1/v1/chat/completions'." }],
])("a prompt's provider failure keeps its class: %s", async (failure, error) => {
  // One session per failure: after a 401 Vibe answers every later turn from its rejected-credential state.
  await withSession(fakeOptions({ FAKE_VIBE_PROMPT_ERROR: JSON.stringify(error) }), async (session) => {
    expect(await promptAndWait(session, "try", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "failed", failure } });
  });
});

test("a cancel ends the running turn as the runtime's own interruption, and the session stays usable", async () => {
  await withSession(fakeOptions(), async (session) => {
    const held = await session.prompt("hold");
    expect(held.response.body).toEqual({ kind: "accepted" });
    // A second prompt mid-turn is refused as already running (-32603 on 3.2.1, -31010 on 3.2.3): OAR holds its own queue.
    expect(session.capabilities.queue).toEqual({ durable: false });
    expect((await session.abort()).response.body).toEqual({ kind: "accepted" });
    expect(await awaitTurnEnd(session, held.request.seq)).toEqual({ kind: "aborted" });
    expect(await promptAndWait(session, "after the cancel", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
  });
});

test("a resume lists the saved sessions first and loads in the listed cwd", async () => {
  const options = fakeOptions({ FAKE_VIBE_SESSION_ID: "vibe-saved" }, { resume: "vibe-saved" });
  await withSession(options, (session) => {
    expect(session.id).toBe("vibe-saved");
    expect(calls(options).slice(0, 3)).toEqual(["initialize", "session/list", "session/load"]);
  });
});

test("an id that session/load reports missing is SessionNotFoundError", async () => {
  const options = fakeOptions({ FAKE_VIBE_SESSION_ID: "vibe-saved", FAKE_VIBE_LOAD_NOT_FOUND: "1" }, { resume: "vibe-saved" });
  const missing = startFakeVibe(fakeExecutable, options);
  await expect(missing).rejects.toBeInstanceOf(SessionNotFoundError);
  await expect(missing).rejects.toMatchObject({ sessionId: "vibe-saved" });
  expect(calls(options)).toContain("session/load");
});

test("a resume in another directory, or of an id the list does not hold, is refused before session/load", async () => {
  // Vibe accepts a load naming another cwd without saying which directory its tools then use (probed 3.2.1).
  const listed = fakeOptions({ FAKE_VIBE_SESSION_CWD: scratchDir("oar-vibe-fake-saved-") }, { resume: "vibe-sess-1" });
  const elsewhere = startFakeVibe(fakeExecutable, listed);
  await expect(elsewhere).rejects.toBeInstanceOf(ResumeCwdError);
  await expect(elsewhere).rejects.toMatchObject({ reason: "other_cwd" });
  expect(calls(listed)).not.toContain("session/load");
  const unlisted = fakeOptions({}, { resume: "never-saved" });
  await expect(startFakeVibe(fakeExecutable, unlisted)).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "cwd", reason: "not_listed" });
  expect(calls(unlisted)).not.toContain("session/load");
});

test("a refused option is refused before anything starts", async () => {
  const options = fakeOptions({}, { launchArgs: ["--setup"] });
  await expect(startFakeVibe(fakeExecutable, options)).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "launchArgs" });
  expect(existsSync(options.env.FAKE_VIBE_CALL_LOG)).toBe(false);
});

/** A `vibe-acp` command that is the fake agent: the listing spawns the command with no arguments. */
function fakeVibeCommand(): { readonly dir: string; readonly command: string } {
  const dir = scratchDir("oar-vibe-fake-bin-");
  if (process.platform === "win32") {
    const cmd = path.join(dir, "vibe-acp.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${fakeVibeScript}" acp %*\r\n`);
    return { dir, command: cmd };
  }
  const command = path.join(dir, "vibe-acp");
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${fakeVibeScript}" acp "$@"\n`);
  chmodSync(command, 0o755);
  return { dir, command };
}

test("listModels opens one session on the agent, projects each model's levels and redacts env secrets", async () => {
  const { dir, command } = fakeVibeCommand();
  const log = path.join(dir, "calls.txt");
  const canary = "sk-vibe-list-models-canary-987654321";
  const listed = await createVibeRuntime().listModels(
    { kind: "available", via: "executable", command },
    { cwd: dir, timeoutMs: 20_000, env: { FAKE_VIBE_CALL_LOG: log, FAKE_VIBE_LEAK_ENV: "AIMOCK_API_KEY", AIMOCK_API_KEY: canary } },
  );
  expect(listed).toEqual({
    kind: "ok",
    models: [
      { id: "model-a", displayName: "model-a [redacted]", default: true, effortLevels: ["off", "low", "high"], defaultEffort: "low" },
      { id: "model-b", displayName: "model-b [redacted]", effortLevels: ["minimal", "xhigh"] },
      { id: "model-c", displayName: "model-c [redacted]", effortLevels: ["off"] },
    ],
  });
  expect(JSON.stringify(listed)).not.toContain(canary);
  // One session, then the delete the agent advertises.
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["initialize", "session/new", "session/delete", "delete"]);
});

test("listModels reports the agent's auth refusal as unauthenticated, and a build without a model option as unsupported", async () => {
  const { dir, command } = fakeVibeCommand();
  const refused = await createVibeRuntime().listModels(
    { kind: "available", via: "executable", command },
    { cwd: dir, timeoutMs: 20_000, env: { FAKE_VIBE_CALL_LOG: path.join(dir, "calls.txt"), FAKE_VIBE_NEW_ERROR: JSON.stringify({ code: -32_000, message: "Missing API key for mistral provider.", data: null }) } },
  );
  expect(refused).toEqual({ kind: "unauthenticated", detail: "Missing API key for mistral provider." });
  await expect(createVibeRuntime().listModels({ kind: "available", via: "bundled" })).resolves.toMatchObject({ kind: "unsupported" });
});

test("the community runtime keeps its probe, installer, listing and status reader", () => {
  const vibe = createVibeRuntime();
  expect(vibe.id).toBe("vibe");
  expect(vibe.refusedSessionOptions.ephemeral).toBeTypeOf("string");
  expect(vibe.sessionCapabilities?.(fakeExecutable)).toMatchObject({ steer: false, stopTask: false, taskEventTypes: [], contextUsage: { tokens: true, contextWindow: true } });
  expect(vibe.manualCompaction?.kind).toBe("unsupported");
  // The status read starts one `vibe-acp` process for `_auth/status`, so it is not declared localOnly.
  expect(vibe.authStatus.localOnly).toBeUndefined();
});

test("credentials name where Vibe 3.2.1 reads a credential, by keyring service and file", () => {
  const { credentials } = createVibeRuntime();
  expect(credentials).toMatchObject({ scope: "single_account", management: "native" });
  const env = credentials?.env ?? [];
  expect(new Set(env.map((variable) => variable.name)).size).toBe(env.length);
  expect(env.every((variable) => variable.field !== undefined)).toBe(true);
  expect(env.find((variable) => variable.name === "MISTRAL_API_KEY")).toMatchObject({ purpose: "api_key", secret: true, field: "apiKey" });
  expect(credentials?.stores).toEqual([
    { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: ".env" },
    { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "config.toml" },
    { kind: "keychain", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", service: "ai.mistral.vibe" },
    { kind: "keychain", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", service: "ai.mistral.vibe.oidc" },
    { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "oidc_tokens.json" },
    { kind: "file", directoryEnv: "VIBE_HOME", defaultDirectory: ".vibe", path: "mcp_oauth_tokens.json" },
  ]);
  // A store directory variable is declared on the stores only, never as a credential variable.
  const directoryVariables = (credentials?.stores ?? []).flatMap((store) => [store.directoryEnv, ...(store.fallbackDirectoryEnvs ?? [])]);
  expect(env.filter((variable) => directoryVariables.includes(variable.name))).toEqual([]);
});

test("the brand is the distributed assets, inline", () => {
  const { brand } = createVibeRuntime();
  const asset = (name: string): string => readFileSync(new URL(`../../../packages/oar/assets/brands/${name}.svg`, import.meta.url), "utf8");
  const svg = (icon: string | null): string => decodeURIComponent((icon ?? "").slice("data:image/svg+xml,".length));
  expect(brand.name).toBe("Mistral Vibe");
  expect(svg(brand.icon)).toBe(asset("vibe"));
  expect(svg(brand.icons?.light ?? null)).toBe(asset("vibe-on-light"));
  expect(svg(brand.icons?.dark ?? null)).toBe(asset("vibe-on-dark"));
  for (const icon of [brand.icons?.light, brand.icons?.dark]) {
    expect(icon?.startsWith("data:image/svg+xml,") ?? false).toBe(true);
    expect(icon ?? "").not.toMatch(/currentColor/u);
  }
  expect(svg(brand.icon)).not.toMatch(/<script|<foreignObject|\son\w+=|(?:href|src)=/iu);
});
