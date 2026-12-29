import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { RuntimeFailureError, SessionNotFoundError, UnsupportedOptionError, usageOf, awaitTurnEnd, promptAndWait, initialSessionView, reduceSessionView } from "../../packages/oar/src/index.js";
import {
  devinAcpArgs,
  devinAcpProfile,
  devinSession,
  supportsDevinBypass,
} from "../../packages/oar/src/runtimes/devin/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { describe } from "../fixtures/acp-session-support.js";

type DevinSessionOptions = Parameters<typeof devinSession>[1];
type StartedDevinSession = Awaited<ReturnType<typeof devinSession>>;

const tempDirs: string[] = [];
const fakeDevinScript = fileURLToPath(new URL("../fixtures/fake-acp-devin.mjs", import.meta.url));
const startFakeDevin = acpSession({ ...devinAcpProfile, args: [fakeDevinScript, "acp"] });
const fakeExecutable = { kind: "available", via: "executable", command: process.execPath } as const;

function scratchDir(prefix: string): string {
  const raw = mkdtempSync(path.join(tmpdir(), prefix));
  const dir = realpathSync(raw);
  tempDirs.push(dir);
  return dir;
}

function readCalls(log: string): readonly string[] {
  return readFileSync(log, "utf8").trim().split("\n");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supportsDevinBypass checks modes.availableModes and configOptions mode selector", () => {
  expect(supportsDevinBypass({ modes: { availableModes: [{ id: "accept-edits" }, { id: "bypass" }] } })).toBe(true);
  expect(supportsDevinBypass({ modes: { availableModes: [{ id: "accept-edits" }, { id: "plan" }] } })).toBe(false);
  expect(supportsDevinBypass({ configOptions: [{ id: "mode", options: [{ value: "accept-edits" }, { value: "bypass" }] }] })).toBe(true);
  expect(supportsDevinBypass({ configOptions: [{ id: "mode", options: [{ value: "accept-edits" }] }] })).toBe(false);
  expect(supportsDevinBypass({})).toBe(false);
});

async function withDevinSession(options: DevinSessionOptions, check: (session: StartedDevinSession) => Promise<void> | void): Promise<void> {
  const session = await startFakeDevin(fakeExecutable, options);
  try {
    await check(session);
  } finally {
    await session.dispose();
  }
}

test.each([true, false])("devin session sets bypass mode only when advertised (advertised=%s)", async (advertiseBypass) => {
  const dir = scratchDir("oar-devin-bypass-");
  const log = path.join(dir, "calls.txt");
  await withDevinSession(
    { cwd: dir, env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_ADVERTISE_BYPASS: advertiseBypass ? "1" : "0" } },
    async (session) => {
      const run = await promptAndWait(session, "check");
      expect(run).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const text = session.records().map((record) => describe(record)).findLast((line) => line.startsWith("event agent_message_chunk"));
      expect(text).toBe(advertiseBypass ? "event agent_message_chunk → text:mode:bypass" : "event agent_message_chunk → text:mode:accept-edits");
      expect(readCalls(log).includes("session/set_mode")).toBe(advertiseBypass);
    },
  );
});

test("devin switches model and effort via session/set_config_option rather than session/set_model", async () => {
  const dir = scratchDir("oar-devin-model-");
  const log = path.join(dir, "calls.txt");
  await withDevinSession(
    { cwd: dir, model: "swe-1-6", effort: "high", env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_ADVERTISE_BYPASS: "1" } },
    (session) => {
      expect(session.model().value).toBe("swe-1-6");
      expect(session.effort().value).toBe("high");
      const calls = readCalls(log);
      expect(calls).not.toContain("session/set_model");
      expect(calls.filter((line) => line === "session/set_config_option")).toHaveLength(2);
      const opening = session.records().map((record) => describe(record));
      expect(opening).toContain("event session/set_config_option → model:swe-1-6, effort:medium");
      expect(opening).toContain("event session/set_config_option → model:swe-1-6, effort:high");
    },
  );
});

test("devin runs a whole terminal command line through a shell", async () => {
  const dir = scratchDir("oar-devin-shell-");
  const marker = path.join(dir, "marker.txt");
  const log = path.join(dir, "calls.txt");
  await withDevinSession({ cwd: dir, env: { FAKE_DEVIN_CALL_LOG: log } }, async (session) => {
    const run = await promptAndWait(session, "terminal-shell");
    expect(run).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    // The line only runs if OAR hands it to a shell: spawned as an executable, the whole line is one missing file.
    expect(readFileSync(marker, "utf8")).toBe("shell-line-ok");
    expect(session.records().map((record) => describe(record)).findLast((line) => line.startsWith("event agent_message_chunk"))).toBe("event agent_message_chunk → text:terminal:shell-line-ok");
    expect(readCalls(log)).toContain("toApp:terminal/create");
  });
});

test("devin maps -32603 sign-in errors at open to RuntimeFailureError('auth') with preserved native cause", async () => {
  const dir = scratchDir("oar-devin-open-auth-");
  const message = "Failed to load team settings: Failed to fetch team settings: Authentication required: invalid api key";
  const secret = "devin-open-auth-sentinel";
  const native = { code: -32_603, message, data: `provider rejected ${secret}` };
  const failure: unknown = await startFakeDevin(fakeExecutable, {
    cwd: dir,
    env: { FAKE_DEVIN_NEW_ERROR: JSON.stringify(native), TEST_API_KEY: secret },
  }).catch((error: unknown) => error);
  const data = "provider rejected [redacted]";
  const reason = `${message}: ${data}`;
  expect(failure).toBeInstanceOf(RuntimeFailureError);
  expect(failure).toMatchObject({
    failure: "auth", reason, message: reason,
    cause: { method: "session/new", native: { code: native.code, message, data } },
  });
});

test("devin maps -32603 sign-in errors on session/prompt to failure: 'auth'", async () => {
  const dir = scratchDir("oar-devin-prompt-auth-");
  const message = "Failed to fetch team settings: Authentication required: invalid api key";
  await withDevinSession(
    { cwd: dir, env: { FAKE_DEVIN_PROMPT_ERROR: JSON.stringify({ code: -32_603, message }) } },
    async (session) => {
      const run = await promptAndWait(session, "check");
      expect(run).toMatchObject({
        kind: "ended",
        outcome: { kind: "failed", failure: "auth", reason: message },
      });
    },
  );
});

test("devin maps -32016 session_not_found on session/load to SessionNotFoundError when listed in cwd", async () => {
  const dir = scratchDir("oar-devin-missing-load-");
  const failure: unknown = await startFakeDevin(fakeExecutable, {
    cwd: dir,
    resume: "devin-sess-1",
    env: { FAKE_DEVIN_SESSION_CWD: dir, FAKE_DEVIN_MISSING_LOAD: "1" },
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SessionNotFoundError);
  expect(failure).toMatchObject({
    sessionId: "devin-sess-1",
    cause: {
      method: "session/load",
      native: {
        code: -32_016,
        message: "Session not found",
        data: { "cognition.ai/errorKind": "session_not_found", "cognition.ai/retryable": false },
      },
    },
  });
});

test("devin refuses cross-directory resume before session/load", async () => {
  const dirA = scratchDir("oar-devin-dir-a-");
  const dirB = scratchDir("oar-devin-dir-b-");
  const log = path.join(dirA, "calls.txt");
  const refused = startFakeDevin(fakeExecutable, {
    cwd: dirB,
    resume: "devin-sess-1",
    env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_SESSION_CWD: dirA },
  });
  await expect(refused).rejects.toBeInstanceOf(UnsupportedOptionError);
  await expect(refused).rejects.toMatchObject({ option: "cwd" });
  expect(readCalls(log)).toEqual(["initialize", "session/list"]);
});

test("devin allows same-directory resume via session/load", async () => {
  const dirA = scratchDir("oar-devin-same-dir-");
  const log = path.join(dirA, "calls.txt");
  writeFileSync(log, "");
  const resumed = await startFakeDevin(fakeExecutable, {
    cwd: dirA,
    resume: "devin-sess-1",
    env: { FAKE_DEVIN_CALL_LOG: log, FAKE_DEVIN_SESSION_CWD: dirA },
  });
  try {
    expect(resumed.id).toBe("devin-sess-1");
    expect(readCalls(log)).toContain("session/load");
  } finally {
    await resumed.dispose();
  }
});

test("devin refuses unsupported session options with UnsupportedOptionError before spawning", async () => {
  expect(devinAcpArgs()).toEqual(["acp"]);
  const installation = { kind: "available", via: "executable", command: "/nonexistent/devin" } as const;
  const refusedCases: readonly { readonly option: string; readonly extra: Partial<DevinSessionOptions> }[] = [
    { option: "additionalDirectories", extra: { additionalDirectories: ["/extra"] } },
    { option: "appendSystemPrompt", extra: { appendSystemPrompt: "append" } },
    { option: "disallowedTools", extra: { disallowedTools: ["Bash"] } },
    { option: "goals", extra: { goals: true } },
    { option: "name", extra: { name: "session-name" } },
    { option: "outputSchema", extra: { outputSchema: { type: "object" } } },
    { option: "serviceTier", extra: { serviceTier: "fast" } },
    { option: "systemPrompt", extra: { systemPrompt: "replace" } },
    { option: "userConfiguration", extra: { userConfiguration: "exclude" } },
  ];
  await Promise.all(refusedCases.map(async ({ option, extra }) => {
    await expect(devinSession(installation, { cwd: "/tmp", ...extra })).rejects.toMatchObject({
      name: "UnsupportedOptionError",
      option,
    });
  }));
});

const acuUpdate = (total: unknown) => ({
  sessionUpdate: "usage_update",
  used: 10,
  size: 100,
  _meta: { "cognition.ai/totalAcuCost": total },
});
const statsUpdate = (requests: unknown) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: "Response statistics" },
  _meta: { "cognition.ai/instant": true, "cognition.ai/sessionStats": { requests } },
});
const acuRequest = (requestId: string, value: unknown) => ({
  requestId,
  responseDimensions: [{ uid: "acu", kind: { type: "cumulativeMetric", value } }],
});

test("Devin exposes the native cumulative estimate separately from token usage", async () => {
  const dir = scratchDir("oar-devin-acu-");
  await withDevinSession({ cwd: dir }, async (session) => {
    expect(session.usage().value).toEqual({ total: null });
    const run = async (updates: readonly { update: unknown; sessionId?: string }[]) => {
      await promptAndWait(session, `acu-fixture ${JSON.stringify(updates)}`);
    };
    await run([{ update: acuUpdate(0) }]);
    expect(session.usage().value).toEqual({ total: null, acu: { total: 0, scope: "native_session", estimated: true } });
    await run([{ update: acuUpdate(0.125) }, { update: acuUpdate(0.125) }, { update: acuUpdate(0.25) }]);
    expect(session.usage().value.acu?.total).toBe(0.25);
    expect(usageOf(session.records(), session.id).value).toEqual(session.usage().value);
    expect(reduceSessionView(initialSessionView(session.id), session.records()).usage).toEqual(session.usage().value);
  });
});

test("Devin rejects invalid and stale ACU snapshots without attributing foreign reports", async () => {
  const dir = scratchDir("oar-devin-acu-invalid-");
  await withDevinSession({ cwd: dir }, async (session) => {
    const run = async (updates: readonly { update: unknown; sessionId?: string }[]) => {
      await promptAndWait(session, `acu-fixture ${JSON.stringify(updates)}`);
    };
    await run([{ update: acuUpdate(0.25) }]);
    await run([{ update: acuUpdate(99), sessionId: "foreign" }, { update: acuUpdate(-1) }, { update: acuUpdate("99") }, { update: acuUpdate(null) }]);
    expect(session.usage().value.acu?.total).toBe(0.25);
    await run([{ update: acuUpdate(0.125) }, { update: statsUpdate([acuRequest("one", 0.125)]) }]);
    expect(session.usage().value.acu?.total).toBe(0.25);
    await run([{ update: statsUpdate([acuRequest("one", 0.125), acuRequest("two", 0.25)]) }]);
    expect(session.usage().value.acu?.total).toBe(0.375);
    await run([{ update: statsUpdate([acuRequest("one", 6), acuRequest("one", 6)]) }, { update: statsUpdate([acuRequest("one", 6), { requestId: "credits", responseDimensions: [{ uid: "credits", kind: { type: "cumulativeMetric", value: 7 } }] }]) }]);
    expect(session.usage().value.acu?.total).toBe(0.375);
  });
});

test("Devin resume can report a native session total without fabricating a since-open delta", async () => {
  const dir = scratchDir("oar-devin-acu-resume-");
  await withDevinSession({ cwd: dir, resume: "devin-sess-1", env: { FAKE_DEVIN_SESSION_CWD: dir, FAKE_DEVIN_RESUME_ACU: "3" } }, async (session) => {
    expect(session.usage().value.total).toBeNull();
    expect(session.usage().value.acu?.total).toBe(3);
    await promptAndWait(session, `acu-fixture ${JSON.stringify([{ update: acuUpdate(3.5) }, { update: acuUpdate(3.5) }])}`);
    expect(session.usage().value.acu?.total).toBe(3.5);
  });
});


test("Devin steering does not duplicate cumulative ACU reports", async () => {
  const dir = scratchDir("oar-devin-acu-steer-");
  await withDevinSession({ cwd: dir }, async (session) => {
    const held = await session.prompt("hold");
    expect(held.kind).toBe("accepted");
    expect(await session.steer?.("acu-steer")).toMatchObject({ kind: "accepted" });
    await awaitTurnEnd(session, held.request.seq);
    expect(session.usage().value.acu?.total).toBe(0.5);
    expect(usageOf(session.records(), session.id).value).toEqual(session.usage().value);
  });
});


test("Devin retains observed ACU when a later turn is cancelled", async () => {
  const dir = scratchDir("oar-devin-acu-cancel-");
  await withDevinSession({ cwd: dir }, async (session) => {
    await promptAndWait(session, `acu-fixture ${JSON.stringify([{ update: acuUpdate(1) }])}`);
    const held = await session.prompt("hold");
    await session.abort();
    expect(await awaitTurnEnd(session, held.request.seq)).toEqual({ kind: "aborted" });
    expect(session.usage().value.acu?.total).toBe(1);
  });
});
