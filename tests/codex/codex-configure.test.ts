/* oxlint-disable max-lines, max-statements -- Each test keeps the configure RPC, its push and the records together. */
import { expect, test, vi } from "vitest";
import type { AvailableInstallation } from "../../packages/oar/src/contracts/installation.js";
import type { SessionOptions } from "../../packages/oar/src/contracts/session-options.js";
import { controlActionsOf, eventsOf } from "../../packages/oar/src/observe/events.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";
import { observedObject } from "../fixtures/approval-record.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "codex", version: "0.177.4" } as const;
const threadId = "thread";

interface SettingsResult {
  readonly pushed?: JsonRecord;
  readonly error?: string;
  readonly omitPush?: boolean;
  readonly notifyBeforeReply?: boolean;
  readonly defer?: boolean;
  readonly exitAfterReply?: boolean;
}

interface Opened {
  readonly session: Session;
  readonly child: FakeLineProcess;
  readonly requests: JsonRecord[];
  readonly releaseSettings: () => void;
}

const defaultSettings = (params: JsonRecord): SettingsResult => ({
  pushed: { model: params.model ?? "gpt-5.5", ...(params.effort === undefined ? {} : { effort: params.effort }) },
});
const defaultOptions: SessionOptions = { cwd: "/work" };

interface SettingsContext {
  readonly message: JsonRecord;
  readonly params: JsonRecord;
  readonly settings: (params: JsonRecord) => SettingsResult;
  readonly emit: (value: Record<string, unknown>) => void;
  readonly fake: FakeLineProcess;
  readonly deferred: (() => void)[];
}

function answerSettingsUpdate(context: SettingsContext): void {
  const { message, params, settings, emit, fake, deferred } = context;
  const result = settings(params);
  if (result.error !== undefined) {
    emit({ id: message.id, error: { code: -32_600, message: result.error } });
    return;
  }
  const push = (): void => {
    emit({ method: "thread/settings/updated", params: { threadId, threadSettings: result.pushed ?? {} } });
  };
  const complete = (): void => {
    if (result.notifyBeforeReply === true) { push(); }
    emit({ id: message.id, result: {} });
    if (result.omitPush !== true && result.notifyBeforeReply !== true) { push(); }
    if (result.exitAfterReply === true) { fake.end(1); }
  };
  if (result.defer === true) { deferred.push(complete); return; }
  complete();
}

async function open(settings: (params: JsonRecord) => SettingsResult = defaultSettings, install: AvailableInstallation = installation, options: SessionOptions = defaultOptions): Promise<Opened> {
  const requests: JsonRecord[] = [];
  const deferred: (() => void)[] = [];
  const child = fakeLineProcess((line, fake) => {
    const message = asRecord(parseJson(line));
    if (message?.id === undefined) { return; }
    if (message.method === undefined) { return; }
    const params = asRecord(message.params) ?? {};
    requests.push(message);
    const emit = (value: Record<string, unknown>): void => { fake.emit(`${JSON.stringify(value)}\n`); };
    if (message.method === "thread/settings/update") {
      answerSettingsUpdate({ message, params, settings, emit, fake, deferred });
      return;
    }
    if (message.method === "turn/start") {
      emit({ id: message.id, result: { turn: { id: "turn-1" } } });
      emit({ method: "turn/started", params: { threadId, turn: { id: "turn-1" } } });
      return;
    }
    if (message.method === "thread/queue/add") {
      emit({ id: message.id, result: { queuedSubmission: { id: "sub-1", input: params.input, clientUserMessageId: params.clientUserMessageId } } });
      return;
    }
    if (message.method === "thread/compact/start") {
      emit({ id: message.id, result: {} });
      return;
    }
    emit({ id: message.id, result: message.method === "thread/start" ? { thread: { id: threadId, ...(options.ephemeral === true ? { ephemeral: true } : {}) }, model: "gpt-5.5" } : {} });
  });
  spawnLineProcess.mockReturnValue(child);
  const session = await codexSession(install, options);
  return {
    session,
    child,
    requests,
    releaseSettings: (): void => { deferred.shift()?.(); },
  };
}

test("configure updates model and effort together, records the request, and folds codex's confirmed push", async () => {
  const opened = await open();
  expect("configure" in opened.session).toBe(true);
  const result = await opened.session.configure?.({ model: "gpt-5.6", effort: "high" });
  expect(result).toMatchObject({ kind: "accepted", response: { body: { kind: "accepted", native: {} } } });
  expect(opened.requests.find((request) => request.method === "thread/settings/update")?.params).toEqual({ threadId, model: "gpt-5.6", effort: "high" });
  expect(opened.session.records().find((record) => record.kind === "request" && record.body.kind === "configure")).toMatchObject({
    body: { kind: "configure", configuration: { model: "gpt-5.6", effort: "high" } },
  });
  expect(opened.session.model().value).toBe("gpt-5.6");
  expect(opened.session.effort().value).toBe("high");
  const records = opened.session.records();
  const frame = records.find((record) => record.kind === "frame" && record.body.type === "thread/settings/updated");
  expect(frame?.kind === "frame" ? frame.body.events : []).toEqual([
    { kind: "model", model: "gpt-5.6" },
    { kind: "effort", effort: "high" },
  ]);
  const configureRequest = records.find((record) => record.kind === "request" && record.body.kind === "configure");
  const configureRequestId = configureRequest?.kind === "request" ? configureRequest.id : "";
  const configureResponse = records.find((record) => record.kind === "response" && record.requestId === configureRequestId);
  expect(configureRequest?.seq).toBeLessThan(frame?.seq ?? -1);
  expect(frame?.seq).toBeLessThan(configureResponse?.seq ?? -1);
  await opened.session.dispose();
});

test("configure rejects effort null on Codex, leaves an omitted model unchanged, and accepts a model-only change", async () => {
  let model = "gpt-5.5";
  let effort: string | null = null;
  const opened = await open((params) => {
    const { model: nextModel, effort: nextEffort } = params;
    if (typeof nextModel === "string") { model = nextModel; }
    if (typeof nextEffort === "string") { effort = nextEffort; }
    return { pushed: { model, effort } };
  });
  const first = await opened.session.configure?.({ model: "gpt-5.6", effort: "high" });
  expect(first?.kind).toBe("accepted");
  expect(opened.session.effort().value).toBe("high");
  const clear = await opened.session.configure?.({ effort: null });
  expect(clear).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(clear?.kind === "rejected" ? clear.reason : "").toContain("effort null");
  expect(opened.session.effort().value).toBe("high");
  expect(opened.requests.filter((request) => request.method === "thread/settings/update")).toHaveLength(1);
  const third = await opened.session.configure?.({ model: "gpt-5.7" });
  expect(third?.kind).toBe("accepted");
  expect(opened.requests.findLast((request) => request.method === "thread/settings/update")?.params).toEqual({ threadId, model: "gpt-5.7" });
  expect(opened.session.model().value).toBe("gpt-5.7");
  expect(opened.session.effort().value).toBe("high");
  await opened.session.dispose();
});

test("configure accepts a no-change request when codex replies without a settings push", async () => {
  let calls = 0;
  const opened = await open(() => {
    calls += 1;
    return calls === 1
      ? { pushed: { model: "gpt-5.5", effort: "high" } }
      : { omitPush: true };
  });
  expect(await opened.session.configure?.({ effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(await opened.session.configure?.({ model: "gpt-5.5", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(await opened.session.configure?.({ model: "gpt-5.5" })).toMatchObject({ kind: "accepted" });
  const records = opened.session.records();
  expect(records.filter((record) => record.kind === "frame" && record.body.type === "thread/settings/updated")).toHaveLength(1);
  expect([opened.session.model().value, opened.session.effort().value]).toEqual(["gpt-5.5", "high"]);
  await opened.session.dispose();
});

test("configure refuses busy while a turn is active and sends no settings update", async () => {
  const opened = await open();
  const prompt = await opened.session.prompt("hold");
  expect(prompt.kind).toBe("accepted");
  const result = await opened.session.configure?.({ model: "gpt-5.6" });
  expect(result).toMatchObject({ kind: "rejected", code: "busy" });
  expect(opened.requests.some((request) => request.method === "thread/settings/update")).toBe(false);
  const records = opened.session.records();
  expect(records.flatMap((record) => eventsOf(record, controlActionsOf(records))).find((event) => event.kind === "control_rejected")).toMatchObject({ action: "configure", code: "busy" });
  await opened.session.dispose();
});

test("configure refuses busy while a persistent session holds an active goal or pending native queue entry", async () => {
  const goal = await open();
  goal.child.emit(`${JSON.stringify({ method: "thread/goal/updated", params: { threadId, goal: { objective: "run", status: "active" } } })}\n`);
  expect(await goal.session.configure?.({ model: "gpt-5.6" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(goal.requests.some((request) => request.method === "thread/settings/update")).toBe(false);
  await goal.session.dispose();

  const queued = await open();
  expect(await queued.session.queue("pending", { inputId: "00000000-0000-4000-8000-000000000010" })).toMatchObject({ kind: "accepted" });
  expect(await queued.session.configure?.({ model: "gpt-5.6" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(queued.requests.some((request) => request.method === "thread/settings/update")).toBe(false);
  await queued.session.dispose();
});

test("controls are gated while configure awaits its settings push", async () => {
  const opened = await open(() => ({ defer: true, pushed: { model: "gpt-5.6", effort: "high" } }));
  const pending = opened.session.configure?.({ model: "gpt-5.6", effort: "high" });
  await expect.poll(() => opened.requests.some((request) => request.method === "thread/settings/update")).toBe(true);
  expect(await opened.session.prompt("blocked")).toMatchObject({ kind: "rejected", code: "busy" });
  expect(await opened.session.queue("blocked")).toMatchObject({ kind: "rejected", code: "busy" });
  expect(await opened.session.compact?.()).toMatchObject({ kind: "rejected", code: "busy" });
  expect(await opened.session.configure?.({ effort: "low" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(opened.requests.some((request) => ["turn/start", "thread/queue/add", "thread/compact/start"].includes(String(request.method)))).toBe(false);
  opened.releaseSettings();
  expect(await pending).toMatchObject({ kind: "accepted" });
  expect(opened.session.effort().value).toBe("high");
  await opened.session.dispose();
});

test("configure refuses invalid or empty changes before any native update", async () => {
  const opened = await open();
  const cases: { readonly model?: string; readonly effort?: string | null }[] = [
    {}, { model: "  " }, { effort: " " }, { model: "gpt-5.6\0" }, { effort: "high\0" },
  ];
  for (const configuration of cases) {
    // oxlint-disable-next-line no-await-in-loop -- Each refusal is asserted before the next configuration is tried.
    const result = await opened.session.configure?.(configuration);
    expect(result).toMatchObject({ kind: "rejected", code: "unsupported" });
  }
  expect(opened.requests.some((request) => request.method === "thread/settings/update")).toBe(false);
  await opened.session.dispose();
});

test("configure rejects a native error and a mismatched settings push without claiming the selection", async () => {
  const failed = await open(() => ({ error: "thread not loaded" }));
  expect(await failed.session.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "thread not loaded" });
  expect(failed.session.effort().value).toBeNull();
  await failed.session.dispose();

  const mismatched = await open(() => ({ pushed: { model: "gpt-5.4", effort: "high" } }));
  expect(await mismatched.session.configure?.({ model: "gpt-5.6" })).toMatchObject({
    kind: "rejected",
    code: "runtime_refused",
    reason: "codex thread/settings/updated reports model gpt-5.4 although gpt-5.6 was configured",
  });
  await mismatched.session.dispose();
});

test("configure settles runtime_exited when the app-server exits while awaiting its settings push", async () => {
  const opened = await open(() => ({ omitPush: true, exitAfterReply: true }));
  expect(await opened.session.configure?.({ model: "gpt-5.6" })).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("dispose settles a configure waiting for its settings push", async () => {
  const opened = await open(() => ({ defer: true, pushed: { model: "gpt-5.6" } }));
  const pending = opened.session.configure?.({ model: "gpt-5.6" });
  await expect.poll(() => opened.requests.some((request) => request.method === "thread/settings/update")).toBe(true);
  await opened.session.dispose();
  expect(await pending).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("an ephemeral held queue drains after configure finishes", async () => {
  const opened = await open(() => ({ defer: true, pushed: { model: "gpt-5.6" } }), installation, { cwd: "/work", ephemeral: true });
  const observerInputId = "00000000-0000-4000-8000-000000000012";
  opened.session.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "thread/settings/updated") {
      void opened.session.queue("from push observer", { inputId: observerInputId });
    }
  });
  const pending = opened.session.configure?.({ model: "gpt-5.6" });
  await expect.poll(() => opened.requests.some((request) => request.method === "thread/settings/update")).toBe(true);
  expect(await opened.session.queue("after configure", { inputId: "00000000-0000-4000-8000-000000000011" })).toMatchObject({ kind: "accepted" });
  expect(opened.requests.some((request) => request.method === "turn/start")).toBe(false);
  opened.releaseSettings();
  const settled = await pending;
  expect(settled).toMatchObject({ kind: "accepted" });
  await expect.poll(() => opened.requests.some((request) => request.method === "turn/start")).toBe(true);
  const drained = opened.session.records().find((record) => record.kind === "request" && record.body.kind === "prompt" && record.body.carries?.includes("00000000-0000-4000-8000-000000000011") === true);
  const observerDrained = opened.session.records().find((record) => record.kind === "request" && record.body.kind === "prompt" && record.body.carries?.includes(observerInputId) === true);
  expect(settled?.response.seq).toBeLessThan(drained?.seq ?? -1);
  expect(observerDrained).toBeUndefined();
  await opened.session.dispose();
});

test("configure is absent below codex 0.133.0 or when the version is unreported", async () => {
  const old = await open(defaultSettings, { kind: "available", via: "executable", command: "codex", version: "0.132.9" });
  expect("configure" in old.session).toBe(false);
  await old.session.dispose();
  const unknown = await open(defaultSettings, { kind: "available", via: "executable", command: "codex" });
  expect("configure" in unknown.session).toBe(false);
  await unknown.session.dispose();
});

test("configure accepts a settings push that arrives before its reply", async () => {
  const opened = await open((params) => ({
    pushed: { model: typeof params.model === "string" ? params.model : "gpt-5.5", effort: params.effort ?? "low" },
    notifyBeforeReply: true,
  }));
  expect(await opened.session.configure?.({ model: "gpt-5.6", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(opened.session.model().value).toBe("gpt-5.6");
  expect(opened.session.effort().value).toBe("high");
  await opened.session.dispose();
});

test("dispose firing on thread/settings/updated settles codex configure unreachable instead of accepted", async () => {
  const opened = await open();
  const disposals: Promise<void>[] = [];
  opened.session.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "thread/settings/updated" && disposals.length === 0) {
      disposals.push(opened.session.dispose());
    }
  });
  const settled = await opened.session.configure?.({ model: "gpt-5.6", effort: "high" });
  await Promise.all(disposals);
  expect(settled?.kind).toBe("rejected");
  expect(["disposed", "runtime_exited"]).toContain(settled?.kind === "rejected" ? settled.code : undefined);
});

test("a synchronous observer edit of the settings push does not change configure's confirmation", async () => {
  const opened = await open(() => ({ pushed: { model: "gpt-5.5", effort: "low" } }));
  opened.session.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "thread/settings/updated") {
      observedObject(observedObject(record.body.native).threadSettings).effort = "high";
    }
  });
  const settled = await opened.session.configure?.({ effort: "high" });
  expect(settled).toMatchObject({
    kind: "rejected",
    code: "runtime_refused",
    reason: "codex thread/settings/updated reports effort low although high was configured",
  });
  expect(opened.session.effort().value).toBe("low");
  await opened.session.dispose();
});
