/* oxlint-disable eslint/max-statements, import/max-dependencies -- Exercise snapshot, malformed inputs, ID reuse, and observer mutation across all user-question adapters. */
import { expect, test } from "vitest";
import type { UserQuestionAnswer, UserQuestionPrompt } from "../packages/oar/src/contracts/user-questions.js";
import type { AppServerClient } from "../packages/oar/src/runtimes/codex/app-server-client.js";
import { codexServerRequests } from "../packages/oar/src/runtimes/codex/runtime-requests.js";
import { createCodexSecretQuestions } from "../packages/oar/src/runtimes/codex/user-questions.js";
import { createMuseUserInputHandler } from "../packages/oar/src/runtimes/muse/user-questions.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { streamJsonAppRequest } from "../packages/oar/src/shared/stream-json/permission.js";
import { createUserQuestions, userQuestionControl } from "../packages/oar/src/shared/user-questions.js";
import { stubMuseClient } from "./fixtures/app-request-observer.js";
import { observedArray, observedObject } from "./fixtures/approval-record.js";

const samplePrompt: UserQuestionPrompt = {
  questions: [
    { id: "q1", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false, allowOther: true, secret: false },
  ],
};

function stubCodexClient(): { readonly client: AppServerClient; readonly replies: { readonly id: string; readonly reply: unknown }[] } {
  const replies: { readonly id: string; readonly reply: unknown }[] = [];
  const client: AppServerClient = {
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    rootPid: () => undefined,
    observeCancellation: async () => { throw new Error("unused"); },
    request: async () => { throw new Error("unused"); },
    notify: () => {},
    respond: (id, reply) => { replies.push({ id, reply }); },
    handle: () => {},
    mark: () => {},
    onExit: () => {},
    kill: () => {},
    resources: async () => null,
  };
  return { client, replies };
}

test("sealSession snapshots UserQuestionAnswer synchronously before the adapter yields", async () => {
  const kernel = createSessionKernel("uq-snapshot");
  const questions = createUserQuestions(kernel);
  const sent: UserQuestionAnswer[] = [];
  questions.hold("r1", samplePrompt, answer => ({ send: () => { sent.push(structuredClone(answer)); }, recorded: answer }));
  const session = sealSession({
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, attribution: "none", images: false },
    prompt: async () => { throw new Error("unused"); },
    queue: async () => { throw new Error("unused"); },
    abort: async () => { throw new Error("unused"); },
    answerQuestion: questions.answer,
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {},
  });

  const declined: UserQuestionAnswer = { kind: "declined", reason: "host declined" };
  const pending = session.answerQuestion?.("r1", declined);
  Object.assign(declined, { kind: "answered", answers: { q1: { selected: ["Yes"] } } });

  expect(await pending).toMatchObject({ kind: "answered", requestId: "r1" });
  expect(sent).toEqual([{ kind: "declined", reason: "host declined" }]);

  questions.hold("r2", samplePrompt, answer => ({ send: () => { sent.push(structuredClone(answer)); }, recorded: answer }));
  const selected = ["No"];
  const answers: Record<string, { selected: string[]; text: string }> = { q1: { selected, text: "initial" } };
  const second = session.answerQuestion?.("r2", { kind: "answered", answers });
  selected[0] = "Yes";
  answers.q1 = { selected: ["Yes"], text: "mutated" };

  expect(await second).toMatchObject({ kind: "answered", requestId: "r2" });
  expect(sent[1]).toEqual({ kind: "answered", answers: { q1: { selected: ["No"], text: "initial" } } });
});

test("malformed untyped UserQuestionAnswer rejects with unsupported and keeps the question pending", async () => {
  const kernel = createSessionKernel("uq-malformed");
  const questions = createUserQuestions(kernel);
  const sent: UserQuestionAnswer[] = [];
  questions.hold("r1", samplePrompt, answer => ({ send: () => { sent.push(answer); }, recorded: answer }));
  const control = userQuestionControl({ answerQuestion: questions.answer });
  const malformed: readonly unknown[] = [
    null,
    [],
    { kind: "unknown" },
    { kind: "declined", reason: 42 },
    { kind: "answered" },
    { kind: "answered", answers: null },
    { kind: "answered", answers: [] },
    { kind: "answered", answers: { q1: null } },
    { kind: "answered", answers: { q1: { selected: "Yes" } } },
    { kind: "answered", answers: { q1: { selected: [123] } } },
    { kind: "answered", answers: { q1: { text: 123 } } },
  ];
  for (const input of malformed) {
    // @ts-expect-error Exercise untyped host input at the public boundary.
    const sealed = control.answerQuestion?.("r1", input);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each refusal must leave this exact question pending.
    expect(await sealed).toMatchObject({ kind: "rejected", requestId: "r1", code: "unsupported" });
    // @ts-expect-error Exercise untyped input directly against createUserQuestions too.
    const direct = questions.answer("r1", input);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Direct calls must reject cleanly without throwing.
    expect(await direct).toMatchObject({ kind: "rejected", requestId: "r1", code: "unsupported" });
  }
  expect(sent).toEqual([]);
  expect(await control.answerQuestion?.("r1", { kind: "declined" })).toMatchObject({ kind: "answered", requestId: "r1" });
  expect(sent).toEqual([{ kind: "declined" }]);
});

test("a withdrawn or premature answerQuestion never answers a replacement question with the same ID", async () => {
  const kernel = createSessionKernel("uq-reuse");
  const questions = createUserQuestions(kernel);
  const sent: { readonly which: string; readonly answer: UserQuestionAnswer }[] = [];

  const premature = questions.answer("reuse", { kind: "declined" });
  questions.hold("reuse", samplePrompt, answer => ({ send: () => { sent.push({ which: "first", answer }); }, recorded: answer }));
  const stale = questions.answer("reuse", { kind: "answered", answers: { q1: { selected: ["Yes"] } } });
  expect(questions.withdraw("reuse")).toBe(true);
  questions.hold("reuse", samplePrompt, answer => ({ send: () => { sent.push({ which: "replacement", answer }); }, recorded: answer }));

  expect(await premature).toMatchObject({ kind: "rejected", requestId: "reuse", code: "unknown_request" });
  expect(await stale).toMatchObject({ kind: "rejected", requestId: "reuse", code: "already_resolved" });
  expect(sent).toEqual([]);

  expect(await questions.answer("reuse", { kind: "declined" })).toMatchObject({ kind: "answered", requestId: "reuse" });
  expect(sent).toEqual([{ which: "replacement", answer: { kind: "declined" } }]);
});

test("Codex user questions isolate prompt and secret itemId from synchronous observer mutations", async () => {
  const kernel = createSessionKernel("codex-uq-obs");
  const questions = createUserQuestions(kernel);
  const remembered: string[] = [];
  const secrets = createCodexSecretQuestions(value => { if (value !== undefined) { remembered.push(value); } });
  const { client, replies } = stubCodexClient();

  kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    const native = observedObject(record.body.native);
    native.itemId = "tampered-item";
    observedArray(native.questions).splice(0);
  });

  codexServerRequests(kernel, client, questions, secrets)("q-1", "item/tool/requestUserInput", {
    itemId: "secret-item",
    questions: [{ id: "tok", header: "Token", question: "API token?", isSecret: true, isOther: true }],
  });

  expect(replies).toEqual([]);
  const outcome = await questions.answer("q-1", { kind: "answered", answers: { tok: { text: "canary-secret-value" } } });
  expect(outcome).toMatchObject({ kind: "answered", requestId: "q-1" });
  expect(remembered).toEqual(["canary-secret-value"]);
  const scrubbed = secrets.scrubNotification("rawResponseItem/completed", {
    item: { type: "function_call_output", call_id: "secret-item", output: JSON.stringify({ answers: { tok: { answers: ["user_note: canary-secret-value"] } } }) },
  });
  expect(JSON.stringify(scrubbed)).not.toContain("canary-secret-value");
});

test("Muse user questions isolate parsed prompts from synchronous observer mutations", async () => {
  const kernel = createSessionKernel("muse-uq-obs");
  const questions = createUserQuestions(kernel);
  const { client, sent } = stubMuseClient();
  let observedId = "";

  kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    observedId = record.id;
    observedArray(observedObject(record.body.native).questions).splice(0);
  });

  createMuseUserInputHandler(kernel, client, "muse-uq-obs", questions).onRequested({
    userInputId: "u-1",
    questions: [{ id: "q1", header: "Pick", question: "Continue?", options: [{ label: "Yes", description: "Proceed" }] }],
  });

  expect(observedId).not.toBe("");
  expect(sent).toEqual([]);
  const outcome = await questions.answer(observedId, { kind: "answered", answers: { q1: { selected: ["Yes"] } } });
  expect(outcome).toMatchObject({ kind: "answered", requestId: observedId });
  expect(sent).toMatchObject([{ method: "userInput/answer", params: { sessionId: "muse-uq-obs", userInputId: "u-1" } }]);
});

test("stream-json user questions hold before publishing and isolate observed native payloads", async () => {
  const kernel = createSessionKernel("stream-uq-obs");
  const questions = createUserQuestions(kernel);
  const written: string[] = [];
  const submitted: ReturnType<typeof questions.answer>[] = [];

  kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    const req = observedObject(observedObject(record.body.native).request);
    observedArray(observedObject(req.input).questions).splice(0);
    submitted.push(questions.answer(record.id, { kind: "answered", answers: { "Continue?": { selected: ["Yes"] } } }));
  });

  streamJsonAppRequest(
    kernel,
    { write: (line: string): void => { written.push(line); } },
    "req-q",
    "can_use_tool",
    {
      request_id: "req-q",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: { questions: [{ header: "Pick", question: "Continue?", options: [{ label: "Yes", description: "Proceed" }], multiSelect: false }] },
      },
    },
    { questionReply: (id, req, answer) => ({ type: "control_response", response: { request_id: id, subtype: "success", req, answer } }) },
    questions,
  );

  expect(submitted).toHaveLength(1);
  expect(await submitted[0]).toMatchObject({ kind: "answered", requestId: "req-q" });
  expect(written).toHaveLength(1);
  expect(written[0]).toContain("\"Continue?\"");
});

test.each(["exited", "released"] as const)("createUserQuestions releases unanswered holders and stops tracking after %s", async (terminal) => {
  const kernel = createSessionKernel(`uq-${terminal}`);
  const questions = createUserQuestions(kernel);
  let replied = false;
  questions.hold("q-1", samplePrompt, () => { replied = true; return { send: () => {}, recorded: {} }; });
  if (terminal === "exited") {
    kernel.processExited(0);
  } else {
    kernel.respond("", { kind: "released", reason: "dispose", nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true });
  }
  expect(questions.withdraw("q-1")).toBe(false);
  expect(questions.clear()).toEqual([]);
  questions.hold("q-late", samplePrompt, () => { replied = true; return { send: () => {}, recorded: {} }; });
  expect(questions.withdraw("q-late")).toBe(false);
  expect(questions.clear()).toEqual([]);
  const outcome = await questions.answer("q-1", { kind: "declined" });
  expect(outcome).toMatchObject({ kind: "rejected", requestId: "q-1", code: terminal === "exited" ? "runtime_exited" : "disposed" });
  expect(replied).toBe(false);
});

test("createUserQuestions drops answer closures on dispose while preserving open IDs for buffered cancellations until exit", async () => {
  const kernel = createSessionKernel("uq-disposing");
  const questions = createUserQuestions(kernel);
  let calls = 0;
  questions.hold("q-1", samplePrompt, () => { calls += 1; return { send: () => {}, recorded: {} }; });
  questions.hold("q-2", samplePrompt, () => { calls += 1; return { send: () => {}, recorded: {} }; });
  const inFlight = questions.answer("q-1", { kind: "declined" });

  const release = Promise.withResolvers<void>();
  const disposing = kernel.dispose(async () => {
    await release.promise;
  });

  expect(await inFlight).toMatchObject({ kind: "rejected", requestId: "q-1", code: "disposed" });
  expect(calls).toBe(0);
  // Buffered native resolution or turn-close frames arriving before exit still withdraw unanswered questions.
  expect(questions.withdraw("q-1")).toBe(true);
  expect(questions.withdraw("q-1")).toBe(false);
  questions.hold("q-buffered", samplePrompt, () => { calls += 1; return { send: () => {}, recorded: {} }; });
  expect(await questions.answer("q-buffered", { kind: "declined" })).toMatchObject({ kind: "rejected", requestId: "q-buffered", code: "disposed" });
  expect(questions.clear()).toEqual(["q-2", "q-buffered"]);

  questions.hold("q-until-exit", samplePrompt, () => { calls += 1; return { send: () => {}, recorded: {} }; });
  kernel.processExited(0);
  release.resolve();
  await disposing;
  expect(questions.clear()).toEqual([]);
  expect(calls).toBe(0);
});
