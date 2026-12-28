/* oxlint-disable import/max-dependencies, eslint/max-lines -- End-to-end KAP coverage intentionally opens the public runtime surface. */
import { afterEach, expect, test } from "vitest";
import { UnsupportedOptionError } from "../../packages/oar/src/contracts/errors.js";
import { ModelConfirmationError } from "../../packages/oar/src/contracts/model-confirmation-error.js";
import { ResumeCwdError } from "../../packages/oar/src/contracts/resume-cwd-error.js";
import { RuntimeFailureError } from "../../packages/oar/src/contracts/runtime-failure-error.js";
import { SessionNotFoundError } from "../../packages/oar/src/contracts/session-not-found-error.js";
import { SessionUnavailableError } from "../../packages/oar/src/contracts/session-unavailable-error.js";
import type { Event, RawEvent, Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { kimiSession } from "../../packages/oar/src/runtimes/kimi/session.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { appRequestKind, appRequestText } from "../../packages/oar/src/observe/app-requests.js";
import { userQuestionOf } from "../../packages/oar/src/shared/user-question-prompt.js";
import { createKapTestFixture, finishAndDispose, randomUUID, sleepMs, waitTurnStarted, waitUntil, type KapTestFixture } from "../fixtures/kimi-kap-support.js";

const cleanups: (() => void)[] = [];

function useFixture(): KapTestFixture {
  const fx = createKapTestFixture();
  cleanups.push(() => { fx.cleanup(); });
  return fx;
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

async function assertFallbackAcp(fx: KapTestFixture, version: string, scenario: string): Promise<void> {
  const session = await fx.open(version, {
    env: { FAKE_KIMI_SCENARIO: scenario, FAKE_KIMI_LOG: fx.logFile },
  });
  expect(session.id).toBe("acp-fallback-session-1");
  expect(session.capabilities.attribution).toBe("opaque");
  await session.dispose();
}

async function releaseAndFinish(session: Session, pendingTurn: Promise<unknown>, label: string): Promise<void> {
  await session.steer?.("release");
  await pendingTurn;
  await finishAndDispose(session, label);
}

test("falls back to ACP on 2.7.2, 2.7.2-botiverse.0, missing /meta capability, and unknown --json flag", async () => {
  const fx = useFixture();
  await assertFallbackAcp(fx, "2.7.2", "normal");
  await assertFallbackAcp(fx, "2.7.2-botiverse.0", "normal");
  await assertFallbackAcp(fx, "2.7.2-botiverse.1", "missing_cap");
  await assertFallbackAcp(fx, "2.7.2-botiverse.1", "unknown_json_flag");
});

test("rejects missing auth without leaking bearer token and surfaces model/effort rejections on open", async () => {
  const fx = useFixture();
  const authEnv = { FAKE_KIMI_SCENARIO: "auth_missing", FAKE_KIMI_TOKEN: "tok-auth-secret" };
  await expect(fx.open("2.7.2-botiverse.1", { env: authEnv })).rejects.toThrow(RuntimeFailureError);
  const leaked = await fx.open("2.7.2-botiverse.1", { env: authEnv }).catch(String);
  expect(leaked).not.toContain("tok-auth-secret");

  await expect(fx.open("2.7.2-botiverse.1", { model: "expected-model", env: { FAKE_KIMI_SCENARIO: "wrong_model" } })).rejects.toThrow(ModelConfirmationError);
  await expect(fx.open("2.7.2-botiverse.1", { effort: "high", env: { FAKE_KIMI_SCENARIO: "wrong_effort" } })).rejects.toThrow(UnsupportedOptionError);
});

test("rejects reserved or duplicate mcpServers names before spawning KAP", async () => {
  const fx = useFixture();
  await expect(fx.open("2.7.2-botiverse.1", {
    mcpServers: [{ name: "__proto__", type: "http", url: "http://127.0.0.1:9999/mcp" }],
  })).rejects.toThrow(UnsupportedOptionError);
  await expect(fx.open("2.7.2-botiverse.1", {
    mcpServers: [
      { name: "dup", command: "echo" },
      { name: "dup", type: "http", url: "http://127.0.0.1:9999/mcp" },
    ],
  })).rejects.toThrow(/twice/iu);
});

test("enforces resume pre-checks for missing, archived, in_use, and mismatched cwd sessions", async () => {
  const fx = useFixture();
  await expect(fx.open("2.7.2-botiverse.1", { resume: "s-1", env: { FAKE_KIMI_SCENARIO: "resume_not_found" } })).rejects.toThrow(SessionNotFoundError);
  await expect(fx.open("2.7.2-botiverse.1", { resume: "s-1", env: { FAKE_KIMI_SCENARIO: "resume_archived" } })).rejects.toThrow(SessionUnavailableError);
  await expect(fx.open("2.7.2-botiverse.1", { resume: "s-1", env: { FAKE_KIMI_SCENARIO: "resume_in_use" } })).rejects.toThrow(SessionUnavailableError);
  await expect(fx.open("2.7.2-botiverse.1", { resume: "s-1", env: { FAKE_KIMI_SCENARIO: "resume_other_cwd" } })).rejects.toThrow(ResumeCwdError);
});

test("forwards mcpServers and appendSystemPrompt on :resume and filters buffered historical turns", async () => {
  const fx = useFixture();
  const opts: Partial<SessionOptions> = {
    resume: "s-resumed",
    appendSystemPrompt: "custom instructions",
    mcpServers: [{ name: "local-http", type: "http", url: "http://127.0.0.1:9999/mcp" }],
    env: { FAKE_KIMI_SCENARIO: "resume_history", FAKE_KIMI_LOG: fx.logFile },
  };
  const session = await fx.open("2.7.2-botiverse.1", opts);
  await session.prompt("hello after cold resume");
  await finishAndDispose(session, "post-resume prompt");
  const resumeCall = fx.readLog().find((entry) => entry.url === "/api/v1/sessions/s-resumed:resume");
  expect(resumeCall?.body).toMatchObject({ append_system_prompt: "custom instructions", mcp_servers: { "local-http": { transport: "http", url: "http://127.0.0.1:9999/mcp" } } });
  expect(JSON.stringify(session.records())).not.toContain("\"kind\":\"text_delta\",\"text\":\"historical-text\"");
});

test("handles WS-before-HTTP race, busy rejection, and mid-turn steer", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { model: "default-model", env: { FAKE_KIMI_LOG: fx.logFile } });
  const pRace = session.prompt("HOLD_FOR_CONTROLS RACE_WS_FIRST");
  await waitTurnStarted(session, "WS-before-HTTP turn.started");
  const busy = await session.prompt("busy");
  const steered = await session.steer?.("steer-msg");
  expect(busy.response.body).toMatchObject({ kind: "rejected", code: "busy" });
  expect(steered?.response.body.kind).toBe("accepted");
  await pRace;
  await finishAndDispose(session, "steered turn");
});

test("supports queue and withdraw lifecycle", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { model: "default-model", env: { FAKE_KIMI_LOG: fx.logFile } });
  const inputId = randomUUID();
  const activeTurn = session.prompt("HOLD_FOR_CONTROLS");
  await waitTurnStarted(session, "held turn for withdraw");
  const queued = await session.queue("withdrawn", { inputId });
  const w1 = await session.withdraw?.(inputId);
  const w2 = await session.withdraw?.(inputId);
  expect([queued.response.body, w1?.response.body, w2?.response.body]).toEqual([
    expect.objectContaining({ kind: "accepted", queued: "adapter" }),
    { kind: "accepted" },
    expect.objectContaining({ kind: "rejected", code: "not_queued" }),
  ]);
  await releaseAndFinish(session, activeTurn, "withdraw release");
});

test("drains queued input after active turn ends", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { model: "default-model", env: { FAKE_KIMI_LOG: fx.logFile } });
  const events: Event[] = [];
  session.events((ev) => { events.push(ev); });
  const activeTurn = session.prompt("HOLD_FOR_CONTROLS");
  await waitTurnStarted(session, "held turn for queue");
  const kept = await session.queue("QUEUED_KEPT", { inputId: randomUUID() });
  expect(kept.response.body).toMatchObject({ kind: "accepted", queued: "adapter" });
  await releaseAndFinish(session, activeTurn, "drained queue turn");
  expect(events.some((e) => e.kind === "text_delta" && e.text.includes("reply:QUEUED_KEPT"))).toBe(true);
});

test("supports image prompt and manual compact", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { model: "default-model", additionalDirectories: [fx.extraDir], env: { FAKE_KIMI_LOG: fx.logFile } });
  const imgRes = await session.prompt("", { images: [{ path: fx.imagePath }] });
  expect(imgRes.response.body.kind).toBe("accepted");
  await waitUntil(() => session.status().value.kind === "idle", "Timed out waiting for image turn");
  const compacted = await session.compact?.();
  expect(compacted?.kind).toBe("completed");
  await session.dispose();
});

test("supports stopTask over WS and rejects idle steer", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { env: { FAKE_KIMI_LOG: fx.logFile } });
  const stopped = await session.stopTask?.("task-99");
  const idleSteer = await session.steer?.("idle");
  expect(stopped?.response.body).toMatchObject({ kind: "accepted", native: { data: { stopped: "task-99" } } });
  expect(idleSteer?.response.body).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  await session.dispose();
});

test("redacts bearer token from raw events and closes WS before shutdown without deleting workspace on normal dispose", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { model: "default-model", additionalDirectories: [fx.extraDir], env: { FAKE_KIMI_LOG: fx.logFile, FAKE_KIMI_TOKEN: "bearer-redact-check" } });
  const raw: RawEvent[] = [];
  session.rawEvents((rec) => { raw.push(rec); });
  await session.prompt("hello");
  await finishAndDispose(session, "hello turn");
  expect(JSON.stringify(raw)).not.toContain("bearer-redact-check");
  const log = fx.readLog();
  expect(log.find((e) => "shutdownWsOpen" in e)?.shutdownWsOpen).toBe(false);
  expect(log.some((e) => e.method === "DELETE" && typeof e.url === "string" && e.url.startsWith("/api/v1/workspaces/"))).toBe(false);
});

function checkInteractionRecords(records: readonly RawEvent[]): void {
  expect(records.filter(r => r.kind === "frame" && r.body.type === "interaction")).toMatchObject([
    { body: { native: { interaction_id: "int-extension", kind: "custom" }, events: [] } },
  ]);
  const requests = records.filter(r => r.kind === "request" && r.direction === "toApp");
  expect(requests).toMatchObject([{ id: "int-question", body: { type: "interaction/question" } }]);
  const [ask] = requests;
  if (ask?.kind !== "request" || ask.body.kind !== "native") { throw new Error("Missing KAP request"); }
  const { type, native } = ask.body;
  expect([appRequestKind(type, native), appRequestText(type, native)]).toEqual(["question", "Select a test color"]);
  expect(userQuestionOf(type, native)?.questions[0]).toMatchObject({ id: "q_0", allowOther: true, multiSelect: false });
  expect(approvalOf(type, native)).toBeNull();
}

async function checkNoHostAnswer(session: Session): Promise<void> {
  expect("answerQuestion" in session).toBe(false);
  if (session.answerApproval !== undefined) {
    await expect(session.answerApproval("int-extension", { kind: "allow_once" })).resolves.toMatchObject({ code: "unknown_request" });
    await expect(session.answerApproval("int-question", { kind: "allow_once" })).resolves.toMatchObject({ code: "unknown_request" });
  }
}

test.each([undefined, "host", "decline"] as const)("KAP keeps unknown interactions raw and dismisses only the question (%s)", async approvals => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { ...(approvals === undefined ? {} : { approvals }), env: { FAKE_KIMI_LOG: fx.logFile } });
  try {
    await session.prompt("INTERACT_QUESTION");
    await waitUntil(() => session.records().some(r => r.kind === "response" && r.requestId === "int-question"), "Missing question dismissal");
    checkInteractionRecords(session.records());
    await checkNoHostAnswer(session);
    expect(fx.readLog().filter(entry => typeof entry.url === "string" && entry.url.includes("/interactions/"))).toMatchObject([
      { method: "POST", url: "/api/v1/sessions/kap-sess-1/interactions/int-question", body: { kind: "question", dismissed: true } },
    ]);
  } finally { await session.dispose(); }
});

test("records and auto-answers interactions", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { env: { FAKE_KIMI_LOG: fx.logFile } });
  const intRes = await session.prompt("INTERACT");
  expect(intRes.response.body.kind).toBe("accepted");
  await waitUntil(() => session.records().some((r) => r.kind === "response" && r.body.kind === "answered"), "Timed out waiting for interaction");
  await finishAndDispose(session, "interaction turn");
  expect(session.records().find((r) => r.kind === "request" && r.direction === "toApp")?.body).toMatchObject({ kind: "native", type: "interaction/approval" });
  expect(fx.readLog().find((entry) => typeof entry.url === "string" && entry.url.includes("/interactions/"))?.body).toMatchObject({ kind: "approval", decision: "approved" });
});

/* oxlint-disable-next-line eslint/max-statements -- This test verifies the complete host approval record and native reply contract. */
test("host approvals hold KAP interactions until the host answers", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  expect(fx.readLog().find((entry) => entry.method === "POST" && entry.url === "/api/v1/sessions")?.body).toMatchObject({ agent_config: { permission_mode: "manual" } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval"), "Timed out waiting for held approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval");
  const requestId = request?.kind === "request" ? request.id : "";
  expect(typeof session.answerApproval).toBe("function");
  const nativeRequest = request?.kind === "request" && request.body.kind === "native" ? request.body : null;
  expect(nativeRequest && appRequestKind(nativeRequest.type, nativeRequest.native)).toBe("approval");
  expect(nativeRequest && appRequestText(nativeRequest.type, nativeRequest.native)).toBe("Running: echo ok");
  expect(nativeRequest === null ? null : approvalOf(nativeRequest.type, nativeRequest.native)).toMatchObject({
    action: { kind: "tool", toolCallId: "call-1" },
    options: [
    { optionId: "approved", kind: "approved" },
    { optionId: "rejected", kind: "rejected" },
    { optionId: "cancelled", kind: "cancelled" },
    ],
  });
  const answered = await session.answerApproval?.(requestId, { kind: "allow_once" });
  expect(answered).toMatchObject({ kind: "answered", requestId });
  expect(fx.readLog().find((entry) => typeof entry.url === "string" && entry.url.includes("/interactions/"))?.body).toMatchObject({ kind: "approval", decision: "approved" });
  await finishAndDispose(session, "host approval turn");
});

/* oxlint-disable-next-line eslint/max-statements -- Check both the recorded outcome and the native POST for a single interaction. */
test("KAP posts the original host decision when the caller reuses an option before HTTP dispatch", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  try {
    await session.prompt("INTERACT");
    const approval = () => session.records().find(r => r.kind === "request" && r.direction === "toApp");
    await waitUntil(() => approval() !== undefined, "waiting for host approval");
    const held = approval();
    if (held?.kind !== "request") { throw new Error("missing KAP request"); }
    const decision = { kind: "option" as const, optionId: "rejected" };
    const pending = session.answerApproval?.(held.id, decision);
    decision.optionId = "approved";
    expect(await pending).toMatchObject({ kind: "answered", response: { body: { native: { decision: "rejected" } } } });
    expect(fx.readLog().filter(entry => typeof entry.url === "string" && entry.url.includes("/interactions/")).map(entry => entry.body))
      .toEqual([{ kind: "approval", decision: "rejected" }]);
  } finally { await session.dispose(); }
});

test("decline approvals use KAP's rejected decision and expose no host control", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "decline", env: { FAKE_KIMI_LOG: fx.logFile } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "response" && r.body.kind === "answered"), "Timed out waiting for declined approval");
  expect("answerApproval" in session).toBe(false);
  expect(fx.readLog().find((entry) => typeof entry.url === "string" && entry.url.includes("/interactions/"))?.body).toMatchObject({ kind: "approval", decision: "rejected" });
  await finishAndDispose(session, "declined approval turn");
});

test("KAP option decisions accept one exact native option ID", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval"), "Timed out waiting for held approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval");
  const requestId = request?.kind === "request" ? request.id : "";
  await expect(session.answerApproval?.(requestId, { kind: "option", optionId: "approved" })).resolves.toMatchObject({ kind: "answered" });
  expect(fx.readLog().find((entry) => typeof entry.url === "string" && entry.url.includes("/interactions/"))?.body).toEqual({ kind: "approval", decision: "approved" });
  await finishAndDispose(session, "option approval turn");
});

test("disposing a host approval withdraws the pending request", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval"), "Timed out waiting for held approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval");
  const requestId = request?.kind === "request" ? request.id : "";
  await session.dispose();
  const afterDispose = await session.answerApproval?.(requestId, { kind: "allow_once" });
  expect(afterDispose?.kind).toBe("rejected");
  expect(["disposed", "runtime_exited"]).toContain(afterDispose?.kind === "rejected" ? afterDispose.code : undefined);
});

test("turn closure withdraws a pending KAP approval", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  await session.prompt("INTERACT_TURN_END");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval"), "Timed out waiting for held approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval");
  const requestId = request?.kind === "request" ? request.id : "";
  await waitUntil(() => session.records().some((r) => r.kind === "frame" && r.body.events.some((event) => event.kind === "app_request_cancelled" && event.requestId === requestId)), "Timed out waiting for approval withdrawal");
  await expect(session.answerApproval?.(requestId, { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  await finishAndDispose(session, "turn-closed approval");
});

async function assertHostCancelSucceeds(
  fx: ReturnType<typeof useFixture>,
  decision: { readonly kind: "cancel" } | { readonly kind: "option"; readonly optionId: "cancelled" },
): Promise<void> {
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval"), "Timed out waiting for held approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp" && r.body.kind === "native" && r.body.type === "interaction/approval");
  const requestId = request?.kind === "request" ? request.id : "";
  await expect(session.answerApproval?.(requestId, decision)).resolves.toMatchObject({ kind: "answered", requestId });
  expect(session.records().some((r) => r.kind === "frame" && r.body.events.some((event) => event.kind === "app_request_cancelled" && event.requestId === requestId))).toBe(false);
  await finishAndDispose(session, "host cancel approval turn");
}

test("KAP host cancel and option cancelled answers succeed despite early WS cancelled echo", async () => {
  const fx = useFixture();
  await assertHostCancelSucceeds(fx, { kind: "cancel" });
  await assertHostCancelSucceeds(fx, { kind: "option", optionId: "cancelled" });
});

test("KAP preserves external cancellation while idle", async () => {
  const fx = useFixture();
  const idleSession = await fx.open("2.7.2-botiverse.1", { approvals: "host" });
  await idleSession.prompt("INTERACT_EXTERNAL_CANCEL");
  await waitUntil(() => idleSession.records().some((r) => r.kind === "frame" && r.body.events.some((event) => event.kind === "app_request_cancelled")), "Timed out waiting for external cancel");
  const idleReq = idleSession.records().find((r) => r.kind === "request" && r.direction === "toApp");
  await expect(idleSession.answerApproval?.(idleReq?.kind === "request" ? idleReq.id : "", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  await idleSession.dispose();
});

test("KAP preserves external cancellation while allow_once is in flight", async () => {
  const fx = useFixture();
  const inflightSession = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_SCENARIO: "interaction_external_cancel_inflight" } });
  await inflightSession.prompt("INTERACT");
  await waitUntil(() => inflightSession.records().some((r) => r.kind === "request" && r.direction === "toApp"), "Timed out waiting for inflight approval");
  const inflightReq = inflightSession.records().find((r) => r.kind === "request" && r.direction === "toApp");
  const inflightId = inflightReq?.kind === "request" ? inflightReq.id : "";
  await expect(inflightSession.answerApproval?.(inflightId, { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(inflightSession.records().some((r) => r.kind === "frame" && r.body.events.some((event) => event.kind === "app_request_cancelled" && event.requestId === inflightId))).toBe(true);
  await inflightSession.dispose();
});

test("KAP attributes answerApproval racing with unexpected WS close to runtime_exited", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { approvals: "host", env: { FAKE_KIMI_SCENARIO: "interaction_drop_ws_inflight" } });
  await session.prompt("INTERACT");
  await waitUntil(() => session.records().some((r) => r.kind === "request" && r.direction === "toApp"), "Timed out waiting for WS-drop approval");
  const request = session.records().find((r) => r.kind === "request" && r.direction === "toApp");
  const requestId = request?.kind === "request" ? request.id : "";
  await expect(session.answerApproval?.(requestId, { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", code: "runtime_exited" });
  await session.dispose();
});

test("ACP fallback selects default for explicit approvals and keeps yolo when omitted", async () => {
  const fx = useFixture();
  const host = await fx.open("2.7.2", { approvals: "host", env: { FAKE_KIMI_LOG: fx.logFile } });
  expect("answerApproval" in host).toBe(true);
  await host.dispose();
  const omitted = await fx.open("2.7.2", { env: { FAKE_KIMI_LOG: fx.logFile } });
  await omitted.dispose();
  const setModes = fx.readLog().filter((entry) => entry.mode === "acp" && entry.method === "session/set_mode");
  const modeIds = setModes.map((entry) => {
    const { params } = entry;
    if (params === null || typeof params !== "object" || Array.isArray(params)) { return undefined; }
    const modeId = "modeId" in params ? params.modeId : undefined;
    return typeof modeId === "string" ? modeId : undefined;
  });
  expect(modeIds).toEqual(["default", "yolo"]);
});

test("ACP fallback refuses explicit approvals when default mode is not advertised", async () => {
  const fx = useFixture();
  await expect(fx.open("2.7.2", { approvals: "host", env: { FAKE_KIMI_SCENARIO: "acp_missing_default" } })).rejects.toThrow(UnsupportedOptionError);
});

test("rejects idle abort and cancels active turn on abort", async () => {
  const fx = useFixture();
  const session = await fx.open("2.7.2-botiverse.1", { env: { FAKE_KIMI_LOG: fx.logFile } });
  const idleAbort = await session.abort();
  expect(idleAbort.response.body).toMatchObject({ kind: "rejected", code: "no_active_turn" });
  await session.prompt("HOLD_FOR_CONTROLS", { inputId: randomUUID() });
  const activeAbort = await session.abort();
  expect(activeAbort.response.body.kind).toBe("accepted");
  await finishAndDispose(session, "abort turn");
});

async function settledError(run: () => Promise<void>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error: unknown) {
    return error;
  }
}

async function captureRejected(
  run: () => Promise<void>,
): Promise<{ readonly caught: unknown; readonly unhandled: readonly unknown[] }> {
  const unhandled: unknown[] = [];
  const onRejected = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onRejected);
  try {
    const caught = await settledError(run);
    await sleepMs(0);
    return { caught, unhandled };
  } finally {
    process.off("unhandledRejection", onRejected);
  }
}

test("rejects missing command or cwd cleanly without emitting an unhandled rejection", async () => {
  const fx = useFixture();
  const missingCmd = await captureRejected(async () => {
    await kimiSession({ kind: "available", via: "executable", command: "/nonexistent/oar-kimi-kap", version: "2.7.2-botiverse.1" }, { cwd: fx.dir });
  });
  const missingCmdCode = missingCmd.caught instanceof Error && "code" in missingCmd.caught ? missingCmd.caught.code : undefined;
  const missingCwd = await captureRejected(async () => {
    await kimiSession({ kind: "available", via: "executable", command: fx.bin, version: "2.7.2-botiverse.1" }, { cwd: `${fx.dir}/missing-cwd` });
  });
  expect(missingCmd.caught).toBeInstanceOf(Error);
  expect(process.platform === "win32" || missingCmdCode === "ENOENT").toBe(true);
  expect(missingCwd.caught).toMatchObject({ code: "ENOENT" });
  expect([missingCmd.unhandled, missingCwd.unhandled]).toEqual([[], []]);
});
