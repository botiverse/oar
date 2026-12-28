/* oxlint-disable import/max-dependencies, eslint/max-statements -- Exercise the public boundary and inspect the native RPC stream in the same test. */
import { afterEach, expect, test, vi } from "vitest";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { factoryRuntime } from "../../packages/oar/src/runtimes/factory/index.js";
import { factorySession } from "../../packages/oar/src/runtimes/factory/session.js";
import { appRequestKind, appRequestText } from "../../packages/oar/src/observe/app-requests.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { eventsOf } from "../../packages/oar/src/observe/events.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
afterEach(() => { spawnLineProcess.mockReset(); });

const installation = { kind: "available", via: "executable", command: "droid", version: "1.12.1" } as const;
const normal = { modelId: "model-a", autonomyMode: "normal", autonomyLevel: "off" };
const automatic = { modelId: "model-a", autonomyMode: "auto-high", autonomyLevel: "high" };
const sessionId = "019a0000-0000-7000-8000-000000000001";
const tool = { toolUse: { name: "Execute", id: "call-1", input: { command: "echo one" } }, confirmationType: "exec", details: { fullCommand: "echo one" } };
const params = {
  toolUses: [tool],
  options: [{ value: "proceed_once", label: "Yes, allow" }, { value: "proceed_always", label: "Always allow" }, { value: "cancel", label: "No, cancel" }],
};
const request = { type: "request", method: "droid.request_permission", id: "r", params };
const emit = (child: FakeLineProcess, message: JsonRecord) => { child.emit(`${JSON.stringify(message)}\n`); };
const notify = (child: FakeLineProcess, notification: JsonRecord) => {
  emit(child, { type: "notification", method: "droid.session_notification", params: { sessionId, notification } });
};
const appEvents = (session: Session) => session.records().flatMap(record => eventsOf(record)).map(event => event.kind).filter(kind => kind.startsWith("app_"));

function fixture(initial: JsonRecord = normal, updated?: JsonRecord, missing?: "reply" | "settings") {
  const sent: JsonRecord[] = [];
  const replies: JsonRecord[] = [];
  const child = fakeLineProcess((line, fake) => {
    const frame = asRecord(parseJson(line));
    if (frame === null) { throw new Error("missing frame"); }
    if (frame.type === "response") { replies.push(frame); return; }
    sent.push(frame);
    const opening = frame.method === "droid.initialize_session" || frame.method === "droid.load_session";
    const result = opening ? { sessionId, settings: initial, cwd: process.cwd() } : {};
    const update = frame.method === "droid.update_session_settings";
    if (!update || missing !== "reply") { emit(fake, { type: "response", id: frame.id, result }); }
    if (update && missing !== "settings") { notify(fake, { type: "settings_updated", settings: updated ?? asRecord(frame.params) }); }
  });
  spawnLineProcess.mockReturnValueOnce(child);
  const open = async (options: Omit<SessionOptions, "cwd">) => factorySession(installation, { cwd: process.cwd(), ...options });
  return { child, sent, replies, open };
}

test.each(["host", "decline"] as const)("Droid %s opens with a verified non-bypass policy", async approvals => {
  const f = fixture();
  const session = await f.open({ approvals });
  try {
    expect(f.sent[0]).toMatchObject({ method: "droid.initialize_session", params: { autonomyMode: "normal", skipPermissionsUnsafe: false } });
    expect(f.sent.some(message => message.method === "droid.update_session_settings")).toBe(false);
    expect("answerApproval" in session).toBe(approvals === "host");
    emit(f.child, request);
    expect(f.replies).toEqual(approvals === "host" ? [] : [expect.objectContaining({ id: "r", result: { selectedOption: "cancel" } })]);
  } finally { await session.dispose(); }
});

test("omitted approvals preserve the unsafe launch and automatic one-time response", async () => {
  const f = fixture(automatic);
  const session = await f.open({ launchArgs: ["--settings", "custom.json"] });
  try {
    expect(f.sent[0]?.params).toMatchObject({ skipPermissionsUnsafe: true });
    expect(f.sent[0]?.params).not.toHaveProperty("autonomyMode");
    expect("answerApproval" in session).toBe(false);
    emit(f.child, request);
    expect(f.replies).toMatchObject([{ id: "r", result: { selectedOption: "proceed_once" } }]);
  } finally { await session.dispose(); }
});

test.each(["1.12.0", "unknown", undefined])("unverified Droid %s refuses before spawning", async version => {
  const legacy = { ...installation, version: version ?? "" };
  expect(factoryRuntime.sessionCapabilities(legacy).refusedSessionOptions?.approvals).toContain("1.12.1");
  expect(factoryRuntime.sessionCapabilities(installation).refusedSessionOptions?.approvals).toBeUndefined();
  await expect(factorySession(legacy, { cwd: process.cwd(), approvals: "host" })).rejects.toMatchObject({ option: "approvals" });
  expect(spawnLineProcess).not.toHaveBeenCalled();
});

test.each(["--auto=high", "--skip-permissions-unsafe", "--skipPermissionsUnsafe=true", "--settings", "--use-spec", "--mission"])("explicit approvals refuse conflicting %s before launch", async flag => {
  await expect(factorySession(installation, { cwd: process.cwd(), approvals: "decline", launchArgs: [flag] })).rejects.toMatchObject({ option: "launchArgs" });
  expect(spawnLineProcess).not.toHaveBeenCalled();
});

test.each([{}, automatic, { autonomyMode: "normal", autonomyLevel: "low" }, { autonomyMode: "auto-high", autonomyLevel: "off" }])("unconfirmed open settings %j cannot admit a prompt", async settings => {
  const f = fixture(settings);
  await expect(f.open({ approvals: "host" })).rejects.toMatchObject({ option: "approvals" });
  expect(f.child.killed()).toBe(true);
  expect(f.sent.map(frame => frame.method)).toEqual(["droid.initialize_session"]);
});

test("resume combines model, effort and autonomy in one update and waits for readback", async () => {
  const f = fixture(automatic, { ...normal, modelId: "model-b", reasoningEffort: "low" });
  const session = await f.open({ resume: sessionId, approvals: "host", model: "model-b", effort: "low" });
  try {
    expect(f.sent[0]).toMatchObject({ method: "droid.load_session", params: { sessionId } });
    expect(f.sent[0]?.params).not.toHaveProperty("skipPermissionsUnsafe");
    expect(f.sent.filter(message => message.method === "droid.update_session_settings")).toMatchObject([
      { params: { modelId: "model-b", reasoningEffort: "low", autonomyMode: "normal" } },
    ]);
    expect(session.records().find(record => record.kind === "frame" && record.body.type === "settings_updated")).toBeDefined();
    expect(session.model().value).toBe("model-b");
  } finally { await session.dispose(); }
});

test("a successful update RPC without the required resume settings is insufficient", async () => {
  const f = fixture(automatic, { autonomyMode: "normal" });
  await expect(f.open({ resume: sessionId, approvals: "decline" })).rejects.toMatchObject({ option: "approvals" });
  expect(f.sent[1]).toMatchObject({ method: "droid.update_session_settings", params: { autonomyMode: "normal" } });
  expect(f.child.killed()).toBe(true);
});

test.each(["reply", "settings"] as const)("resume refuses and closes the process when the update %s never arrives", async missing => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = fixture(automatic, normal, missing);
    const rejected = expect(f.open({ resume: sessionId, approvals: "host" })).rejects.toMatchObject({ option: "approvals" });
    await vi.advanceTimersByTimeAsync(10_001);
    await rejected;
    expect(f.child.killed()).toBe(true);
    expect(f.sent.map(frame => frame.method)).toEqual(["droid.load_session", "droid.update_session_settings"]);
  } finally { vi.useRealTimers(); }
});

test("a synchronous observer can reject the actual Execute request without promoting a reused decision", async () => {
  const f = fixture();
  const session = await f.open({ approvals: "host" });
  try {
    const decision: { kind: "reject" | "allow_once" } = { kind: "reject" };
    const answers: ReturnType<NonNullable<Session["answerApproval"]>>[] = [];
    session.rawEvents(record => {
      if (record.kind === "request" && record.direction === "toApp" && session.answerApproval !== undefined) {
        answers.push(session.answerApproval(record.id, decision));
        decision.kind = "allow_once";
      }
    });
    emit(f.child, request);
    expect(await answers[0]).toMatchObject({ kind: "answered" });
    notify(f.child, { type: "permission_resolved", requestId: "r", selectedOption: "cancel" });
    expect(appEvents(session)).toEqual(["app_request", "app_answered"]);
    expect(f.replies).toEqual([{ type: "response", jsonrpc: "2.0", factoryApiVersion: "1.0.0", id: "r", result: { selectedOption: "cancel" } }]);
  } finally { await session.dispose(); }
});

test.each(["permission_resolved", "agent_turn_completed"])("%s retires a stale approval before another microtask can answer", async type => {
  const f = fixture();
  const session = await f.open({ approvals: "host" });
  try {
    emit(f.child, request);
    const submitted = session.answerApproval?.("r", { kind: "allow_once" });
    notify(f.child, { type, requestId: "r", reason: "completed" });
    expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
    await expect.poll(() => appEvents(session)).toEqual(["app_request", "app_request_cancelled"]);
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
    expect(f.replies).toEqual([]);
  } finally { await session.dispose(); }
});

test("a successful interrupt retires approvals before the delayed turn end", async () => {
  const f = fixture();
  const session = await f.open({ approvals: "host" });
  try {
    expect(await session.prompt("prompt")).toMatchObject({ kind: "accepted" });
    emit(f.child, request);
    expect(await session.abort()).toMatchObject({ kind: "accepted" });
    expect(await session.answerApproval?.("r", { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
    notify(f.child, { type: "agent_turn_completed", reason: "cancelled" });
    expect(appEvents(session)).toEqual(["app_request", "app_request_cancelled"]);
    expect(f.replies).toEqual([]);
  } finally { await session.dispose(); }
});

test.each(["disposed", "runtime_exited"])("a pending answer cannot write after %s", async code => {
  const f = fixture();
  const session = await f.open({ approvals: "host" });
  try {
    emit(f.child, request);
    const answer = session.answerApproval?.("r", { kind: "allow_once" });
    if (code === "disposed") {
      // Keep the transport alive until the assertion so dispose and actual process exit are distinct.
      vi.spyOn(f.child, "kill").mockImplementationOnce(() => {});
      void session.dispose();
    } else { f.child.end(1); }
    expect(await answer).toMatchObject({ kind: "rejected", code });
    expect(f.replies).toEqual([]);
  } finally {
    f.child.end(0);
    await session.dispose();
  }
});

test("Factory projection keeps the actual offered vocabulary and every action in a grouped approval", () => {
  const type = request.method;
  expect(appRequestKind(type)).toBe("approval");
  expect(approvalOf(type, request)).toEqual({
    action: { kind: "exec", toolName: "Execute", toolCallId: "call-1", title: "echo one", input: tool.toolUse.input },
    options: params.options.map(({ value, label }) => ({ optionId: value, label, kind: value })),
  });
  const toolUses = [tool, { toolUse: { name: "Edit", id: "call-2", input: { file_path: "two" } } }];
  const batch = { ...request, params: { ...params, toolUses } };
  expect(appRequestText(type, batch)).toBe("echo one\nEdit");
  expect(approvalOf(type, batch)?.action).toEqual({ title: "echo one\nEdit", input: toolUses });
  expect(approvalOf(type, { params: { toolUses: [tool, null] } })).toBeNull();
  expect(approvalOf(type, {})).toBeNull();
});

function heldStatsFixture() {
  const sent: JsonRecord[] = [];
  const replies: JsonRecord[] = [];
  const pendingStats: (() => void)[] = [];
  const child = fakeLineProcess((line, fake) => {
    const frame = asRecord(parseJson(line));
    if (frame === null) { throw new Error("missing frame"); }
    if (frame.type === "response") { replies.push(frame); return; }
    sent.push(frame);
    if (frame.method === "droid.initialize_session") {
      emit(fake, { type: "response", id: frame.id, result: { sessionId, settings: normal, cwd: process.cwd() } });
      return;
    }
    if (frame.method === "droid.get_context_stats" && sent.some(entry => entry.method === "droid.add_user_message")) {
      pendingStats.push(() => { emit(fake, { type: "response", id: frame.id, result: { totalTokens: 10, maxTokens: 1000, usagePercentage: 1 } }); });
      return;
    }
    emit(fake, { type: "response", id: frame.id, result: {} });
  });
  spawnLineProcess.mockReturnValueOnce(child);
  return { child, replies, pendingStats, open: async () => factorySession(installation, { cwd: process.cwd(), approvals: "host" }) };
}

test.each(["permission_resolved", "agent_turn_completed"])("a queued missed-steer permission cannot be granted after %s arrived", async type => {
  const f = heldStatsFixture();
  const session = await f.open();
  try {
    const answers: Promise<unknown>[] = [];
    session.rawEvents(record => {
      if (record.kind === "request" && record.direction === "toApp" && record.id === "perm-t2" && session.answerApproval) {
        answers.push(session.answerApproval(record.id, { kind: "allow_once" }));
      }
    });
    const first = await session.prompt("turn-1");
    notify(f.child, { type: "droid_working_state_changed", newState: "streaming_assistant_message" });
    const missed = await session.steer?.("missed-steer");
    const t1 = first.request.body.kind === "prompt" ? first.request.body.inputId : undefined;
    const t2 = missed?.request.body.kind === "steer" ? missed.request.body.inputId : undefined;
    notify(f.child, { type: "agent_turn_completed", turnId: t1, reason: "completed" });
    await expect.poll(() => f.pendingStats.length).toBe(1);
    emit(f.child, { ...request, id: "perm-t2" });
    // A sync observer sees the permission only after the following lines have arrived.
    notify(f.child, { type: "droid_working_state_changed", newState: "streaming_assistant_message" });
    if (type === "permission_resolved") { notify(f.child, { type, requestId: "perm-t2" }); }
    notify(f.child, { type: "agent_turn_completed", turnId: t2, reason: "cancelled" });
    f.pendingStats[0]?.();
    await expect.poll(() => session.records().filter(record => record.kind === "frame" && record.body.type === "agent_turn_completed").length).toBe(2);
    const records = session.records();
    const t1End = records.find(record => record.kind === "frame" && record.body.type === "agent_turn_completed" && record.body.events.some(event => event.kind === "turn_ended" && event.inputId === t1));
    const perm = records.find(record => record.kind === "request" && record.direction === "toApp" && record.id === "perm-t2");
    const t2End = records.find(record => record.kind === "frame" && record.body.type === "agent_turn_completed" && record.body.events.some(event => event.kind === "turn_ended" && event.inputId === t2));
    expect(answers).toHaveLength(1);
    expect(await answers[0]).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(perm?.seq).toBeGreaterThan(t1End?.seq ?? -1);
    expect(t2End?.seq).toBeGreaterThan(perm?.seq ?? -1);
    expect(viewOf(records).pendingRequests).toEqual([]);
    expect(await session.answerApproval?.("perm-t2", { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(f.replies).toEqual([]);
  } finally { await session.dispose(); }
});

test("process exit while frameQueue drains attributes answerApproval to runtime_exited", async () => {
  const f = heldStatsFixture();
  const session = await f.open();
  try {
    await session.prompt("turn-1");
    emit(f.child, { ...request, id: "perm-exit" });
    notify(f.child, { type: "agent_turn_completed", turnId: "other-turn", reason: "completed" });
    const answer = session.answerApproval?.("perm-exit", { kind: "allow_once" });
    f.child.end(1);
    expect(await answer).toMatchObject({ kind: "rejected", code: "runtime_exited" });
    expect(f.replies).toEqual([]);
  } finally { f.child.end(0); await session.dispose(); }
});

test("disposing synchronously in a decline observer suppresses the automatic wire reply and answered record", async () => {
  const f = fixture();
  const session = await f.open({ approvals: "decline" });
  const disposals: Promise<void>[] = [];
  session.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp" && record.id === "r") { disposals.push(session.dispose()); }
  });
  emit(f.child, request);
  await Promise.all(disposals);
  expect(f.replies).toEqual([]);
  expect(session.records().filter(record => record.kind === "response" && record.requestId === "r")).toEqual([]);
});
