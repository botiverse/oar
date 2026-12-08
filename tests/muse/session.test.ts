import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  ModelConfirmationError,
  SessionNotFoundError,
  UnsupportedOptionError,
  museRuntime,
  userQuestionOf,
  type AvailableInstallation,
  type Session,
  type SessionOptions,
} from "../../packages/oar/src/index.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { eventually, fakeAgentBinary } from "../fixtures/process-tree.js";

const fakeMuse = path.resolve(import.meta.dirname, "fake-muse-serve.mjs");

async function withFakeSession(
  prefix: string,
  extra: Omit<SessionOptions, "cwd">,
  run: (session: Session, dir: string, inst: AvailableInstallation) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const inst: AvailableInstallation = { kind: "available", via: "executable", command: fakeAgentBinary(dir, [fakeMuse]), version: "1.4.25" };
  try {
    const session = await museRuntime.session(inst, { cwd: dir, ...extra });
    try {
      await run(session, dir, inst);
    } finally {
      await session.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const turnEndsOf = (session: Session): number =>
  session.records().filter((r) => r.kind === "frame" && r.body.events.some((e) => e.kind === "turn_ended")).length;

test("runs prompt with inputId correlation, tools, subagents, nativeSessionFile, and redaction", async () => {
  await withFakeSession("oar-muse-sess-", {
    name: "work-session",
    appendSystemPrompt: "Be crisp.",
    mcpServers: [{ name: "srv", type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer secret-tok" } }],
  }, async (session) => {
    expect(await session.nativeSessionFile?.()).toContain(".jsonl");
    const inputId = randomUUID();
    expect(await session.prompt("run tool and subagent", { inputId })).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => turnEndsOf(session) >= 1, 3000)).toBe(true);
    const events = session.records().flatMap((r) => (r.kind === "frame" ? r.body.events : []));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "turn_active", inputId }),
      expect.objectContaining({ kind: "user_message", inputId, input: "run tool and subagent" }),
      expect.objectContaining({ kind: "tool_call_started", callId: "call-1", tool: "bash" }),
      expect.objectContaining({ kind: "task_started", taskId: "agent-1", taskType: "agent" }),
      expect.objectContaining({ kind: "session_linked", child: "019a0000-0000-7000-8000-000000000999" }),
      expect.objectContaining({ kind: "turn_ended", inputId, outcome: { kind: "completed" } }),
    ]));
    expect(JSON.stringify(session.records())).not.toContain("secret-tok");
  });
});

test("supports steer with expectedTurnId, queue + withdraw, and idle steer refusal", async () => {
  await withFakeSession("oar-muse-ctrl-", {}, async (session) => {
    expect(await session.steer?.("too early")).toMatchObject({ response: { body: { kind: "rejected", code: "no_active_turn" } } });
    expect(await session.prompt("hold please")).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => session.records().some((r) => r.kind === "frame" && r.body.type === "turn/started"), 3000)).toBe(true);

    const qId = randomUUID();
    expect(await session.queue("queued followup", { inputId: qId })).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(session.records().some((r) => r.kind === "frame" && r.body.events.some((e) => e.kind === "input_queued" && e.inputId === qId))).toBe(true);
    expect(await session.withdraw?.(qId)).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await session.withdraw?.(qId)).toMatchObject({ response: { body: { kind: "rejected", code: "not_queued" } } });
    expect(await session.steer?.("release now")).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => turnEndsOf(session) >= 1, 3000)).toBe(true);
  });
});

test("steer with inputId attributes steered user_message without overwriting prompt inputId on turn_ended", async () => {
  await withFakeSession("oar-muse-steer-id-", {}, async (session) => {
    const [promptId, steerId] = [randomUUID(), randomUUID()];
    expect(await session.prompt("hold please", { inputId: promptId })).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => session.records().some((r) => r.kind === "frame" && r.body.type === "turn/started"), 3000)).toBe(true);
    expect(await session.steer?.("release now", { inputId: steerId })).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => turnEndsOf(session) >= 1, 3000)).toBe(true);
    const events = session.records().flatMap((r) => (r.kind === "frame" ? r.body.events : []));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "user_message", input: "hold please", inputId: promptId }),
      expect.objectContaining({ kind: "user_message", input: "release now", inputId: steerId }),
      expect.objectContaining({ kind: "turn_ended", inputId: promptId, outcome: { kind: "completed" } }),
    ]));
  });
});

test("supports stopTask, manual compact, and abort", async () => {
  await withFakeSession("oar-muse-abort-", {}, async (session) => {
    expect(await session.stopTask?.("agent-1")).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await session.compact?.()).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => session.records().some((r) => r.kind === "frame" && r.body.events.some((e) => e.kind === "compaction_ended" && e.outcome === "completed")), 3000)).toBe(true);

    await session.prompt("hold for abort");
    expect(await eventually(() => session.records().some((r) => r.kind === "frame" && r.body.type === "turn/started"), 3000)).toBe(true);
    expect(await session.abort()).toMatchObject({ response: { body: { kind: "accepted" } } });
    expect(await eventually(() => session.records().some((r) => r.kind === "frame" && r.body.events.some((e) => e.kind === "turn_ended" && e.outcome.kind === "aborted")), 3000)).toBe(true);
  });
});

test("surfaces SessionNotFoundError, ModelConfirmationError, effort/fork setters, and fork option refusals", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-muse-open-"));
  const inst: AvailableInstallation = { kind: "available", via: "executable", command: fakeAgentBinary(dir, [fakeMuse]), version: "1.4.25" };
  try {
    await expect(museRuntime.session(inst, { cwd: dir, resume: "missing" })).rejects.toBeInstanceOf(SessionNotFoundError);
    await expect(museRuntime.session(inst, { cwd: dir, model: "muse-code-1", env: { FAKE_MUSE_REPORTED_MODEL: "other-model" } })).rejects.toBeInstanceOf(ModelConfirmationError);
    await expect(museRuntime.session(inst, { cwd: dir, resume: "src", fork: {}, appendSystemPrompt: "extra" })).rejects.toBeInstanceOf(UnsupportedOptionError);
    const forked = await museRuntime.session(inst, { cwd: dir, resume: "019a0000-0000-7000-8000-000000000001", fork: { through: "turn-1" }, model: "muse-code-fast", effort: "high" });
    expect({ id: forked.id, view: viewOf(forked.records()) }).toMatchObject({
      id: "019a0000-0000-7000-8000-0000000000f0",
      view: { model: "muse-code-fast", effort: "high" },
    });
    await forked.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routes host userInput/request through userQuestionOf and picks approval by decision", async () => {
  await withFakeSession("oar-muse-uq-", { userQuestions: "host" }, async (session) => {
    await session.prompt("ask question");
    expect(await eventually(() => session.records().some((r) => r.kind === "request" && r.body.kind === "native" && r.body.type === "userInput/request"), 3000)).toBe(true);
    const req = session.records().find((r) => r.kind === "request" && r.body.kind === "native" && r.body.type === "userInput/request");
    const [pending] = viewOf(session.records()).pendingRequests;
    expect(userQuestionOf(pending?.type ?? "", pending?.body)?.questions[0]?.id).toBe("q1");
    expect(await session.answerQuestion?.(req?.kind === "request" ? req.id : "", { kind: "answered", answers: { q1: { selected: ["Blue"] } } })).toMatchObject({ kind: "answered" });
    expect(await eventually(() => turnEndsOf(session) >= 1, 3000)).toBe(true);

    await session.prompt("needs approval");
    expect(await eventually(() => turnEndsOf(session) >= 2, 3000)).toBe(true);
    expect(session.records().some((r) => r.kind === "response" && r.body.kind === "answered" && JSON.stringify(r.body.native).includes("allow-once"))).toBe(true);
  });
});
