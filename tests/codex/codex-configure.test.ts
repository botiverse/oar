/* oxlint-disable max-statements -- Each test keeps the configure RPC, its push and the records together. */
import { expect, test, vi } from "vitest";
import { controlActionsOf, eventsOf } from "../../packages/oar/src/observe/events.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "codex", version: "0.177.4" } as const;
const threadId = "thread";

interface SettingsResult {
  readonly pushed?: JsonRecord;
  readonly error?: string;
  readonly omitPush?: boolean;
  readonly notifyBeforeReply?: boolean;
}

interface Opened { readonly session: Session; readonly child: FakeLineProcess; readonly requests: JsonRecord[] }

async function open(settings: (params: JsonRecord) => SettingsResult = (params) => ({ pushed: { model: params.model ?? "gpt-5.5", ...(params.effort === undefined ? {} : { effort: params.effort }) } })): Promise<Opened> {
  const requests: JsonRecord[] = [];
  const child = fakeLineProcess((line, fake) => {
    const message = asRecord(parseJson(line));
    if (message?.id === undefined) { return; }
    if (message.method === undefined) { return; }
    const params = asRecord(message.params) ?? {};
    requests.push(message);
    const emit = (value: Record<string, unknown>): void => { fake.emit(`${JSON.stringify(value)}\n`); };
    if (message.method === "thread/settings/update") {
      const result = settings(params);
      if (result.error !== undefined) {
        emit({ id: message.id, error: { code: -32_600, message: result.error } });
        return;
      }
      const push = (): void => {
        emit({ method: "thread/settings/updated", params: { threadId, threadSettings: result.pushed ?? {} } });
      };
      if (result.notifyBeforeReply === true) { push(); }
      emit({ id: message.id, result: {} });
      if (result.omitPush !== true && result.notifyBeforeReply !== true) { push(); }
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
    emit({ id: message.id, result: message.method === "thread/start" ? { thread: { id: threadId }, model: "gpt-5.5" } : {} });
  });
  spawnLineProcess.mockReturnValue(child);
  const session = await codexSession(installation, { cwd: "/work" });
  return { session, child, requests };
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

test("configure accepts effort null to clear effort and leaves an omitted model unchanged", async () => {
  let model = "gpt-5.5";
  let effort: string | null = null;
  const opened = await open((params) => {
    const { model: nextModel, effort: nextEffort } = params;
    if (typeof nextModel === "string") { model = nextModel; }
    if (typeof nextEffort === "string" || nextEffort === null) { effort = nextEffort; }
    return { pushed: { model, effort } };
  });
  const first = await opened.session.configure?.({ model: "gpt-5.6", effort: "high" });
  expect(first?.kind).toBe("accepted");
  expect(opened.session.effort().value).toBe("high");
  const result = await opened.session.configure?.({ effort: null });
  expect(result?.kind).toBe("accepted");
  expect(opened.requests.findLast((request) => request.method === "thread/settings/update")?.params).toEqual({ threadId, effort: null });
  expect(opened.session.model().value).toBe("gpt-5.6");
  expect(opened.session.effort().value).toBeNull();
  const third = await opened.session.configure?.({ model: "gpt-5.7" });
  expect(third?.kind).toBe("accepted");
  expect(opened.requests.findLast((request) => request.method === "thread/settings/update")?.params).toEqual({ threadId, model: "gpt-5.7" });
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

test("configure refuses invalid or empty changes before any native update", async () => {
  const opened = await open();
  const cases: { readonly model?: string; readonly effort?: string | null }[] = [{}, { model: "  " }, { effort: " " }];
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
