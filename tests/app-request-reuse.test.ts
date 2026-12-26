/* oxlint-disable import/max-dependencies -- Exercise both transports and the public view of their shared request ID space. */
import { expect, test } from "vitest";
import { appRequestKind, appRequestText } from "../packages/oar/src/observe/app-requests.js";
import { eventsOf } from "../packages/oar/src/observe/events.js";
import { initialSessionView, reduceSessionView, reduceSessionViewEvent, viewOf, type SessionView } from "../packages/oar/src/observe/session-view.js";
import { claudeQuestionReply } from "../packages/oar/src/runtimes/claude/user-questions.js";
import { createCodexApprovals } from "../packages/oar/src/runtimes/codex/approvals.js";
import { codexServerRequests } from "../packages/oar/src/runtimes/codex/runtime-requests.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { createStreamJsonApprovals } from "../packages/oar/src/shared/stream-json/approvals.js";
import { streamJsonAppRequest } from "../packages/oar/src/shared/stream-json/permission.js";
import { isClaudeQuestionTool } from "../packages/oar/src/shared/user-question-prompt.js";
import { createUserQuestions } from "../packages/oar/src/shared/user-questions.js";
import { stubCodexClient } from "./fixtures/app-request-observer.js";

const id = "7";
const prompt = { questions: [{ id: "color", question: "Which color?" }] };

function codex() {
  const kernel = createSessionKernel("root");
  const { client, replies } = stubCodexClient();
  const questions = createUserQuestions(kernel);
  const approvals = createCodexApprovals(kernel);
  const receive = codexServerRequests(kernel, client, questions, undefined, approvals);
  return {
    kernel, questions, approvals, replies,
    approve: () => { receive(id, "item/commandExecution/requestApproval", { command: "echo test" }); },
    ask: () => { receive(id, "item/tool/requestUserInput", prompt); },
    automatic: () => { receive(id, "item/tool/requestUserInput", { questions: [...prompt.questions, false] }); },
  };
}

function claude() {
  const kernel = createSessionKernel("root");
  const replies: string[] = [];
  const child = { write: (line: string) => { replies.push(line); } };
  const questions = createUserQuestions(kernel);
  const approvals = createStreamJsonApprovals("Claude", isClaudeQuestionTool)(kernel, child.write);
  const receive = (tool: string, input: unknown) => {
    const request = { subtype: "can_use_tool", tool_name: tool, input };
    streamJsonAppRequest(kernel, child, id, request.subtype, { request_id: id, request }, {
      questionReply: claudeQuestionReply,
      appRequestResponse: () => ({ behavior: "deny" }),
    }, questions, approvals, { agentPath: ["worker"] });
  };
  return {
    kernel, questions, approvals, replies,
    approve: () => { receive("Bash", { command: "echo test" }); },
    ask: () => { receive("AskUserQuestion", prompt); },
    automatic: () => { receive("AskUserQuestion", { questions: [] }); },
  };
}

for (const { name, open } of [{ name: "Codex", open: codex }, { name: "Claude", open: claude }]) {
  test(`${name} does not send a submitted grant to a question reusing the ID`, async () => {
    const f = open();
    f.approve();
    const stale = f.approvals.answer(id, { kind: "allow_once" });
    f.ask();
    expect(await stale).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(f.replies).toHaveLength(0);
    expect(await f.questions.answer(id, { kind: "declined" })).toMatchObject({ kind: "answered" });
    expect(f.replies).toHaveLength(1);
    expect(viewOf(f.kernel.records()).pendingRequests).toEqual([]);
  });

  test(`${name} does not send a question answer to an approval reusing the ID`, async () => {
    const f = open();
    f.ask();
    const stale = f.questions.answer(id, { kind: "declined" });
    f.approve();
    expect(await stale).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(f.replies).toHaveLength(0);
    expect(await f.approvals.answer(id, { kind: "reject" })).toMatchObject({ kind: "answered" });
    expect(f.replies).toHaveLength(1);
  });

  test(`${name} retires both host controls before an automatic reply`, async () => {
    const f = open();
    f.ask();
    f.approve();
    f.automatic();
    expect(await f.approvals.answer(id, { kind: "allow_once" })).toMatchObject({ code: "already_resolved" });
    expect(await f.questions.answer(id, { kind: "declined" })).toMatchObject({ code: "already_resolved" });
    expect(f.replies).toHaveLength(1);
    expect(viewOf(f.kernel.records()).pendingRequests).toEqual([]);
  });
}

test("a held stream-json question keeps the originating agent path on its response", async () => {
  const f = claude();
  f.ask();
  const outcome = await f.questions.answer(id, { kind: "declined" });
  expect(outcome).toMatchObject({ kind: "answered", response: { requestId: id, agentPath: ["worker"] } });
  expect(f.kernel.records()).toMatchObject([
    { kind: "request", agentPath: ["worker"] },
    { kind: "response", agentPath: ["worker"] },
  ]);
});

function displayed(view: SessionView) {
  return view.messages.flatMap(message => message.kind === "turn" || message.kind === "activity"
    ? message.sections.flatMap(section => section.parts.flatMap(part => part.kind === "app_request" ? [{
      path: section.agentPath,
      kind: appRequestKind(part.type, part.body),
      text: appRequestText(part.type, part.body),
      answered: part.answered,
      cancelled: part.cancelled === true,
    }] : []))
    : []);
}

test("event-only consumers see the replacement owner and the latest answer", () => {
  const kernel = createSessionKernel("root");
  kernel.request("toApp", { kind: "native", type: "approval/request", native: {} }, { id });
  const latest = kernel.request("toApp", { kind: "native", type: "userInput/request", native: prompt }, { id, agentPath: ["worker"] });
  const flat = () => kernel.records().flatMap(record => eventsOf(record)).reduce((state, event) => reduceSessionViewEvent(state, event), initialSessionView());
  const waiting = flat();
  kernel.respond(id, { kind: "answered", native: {} }, { agentPath: ["worker"] });
  const final = flat();
  expect(waiting.pendingRequests).toEqual([{ requestId: id, sessionId: "root", type: "userInput/request", agentPath: ["worker"], seq: latest.seq }]);
  expect(final.pendingRequests).toEqual([]);
  expect(displayed(final)).toMatchObject([{ kind: "approval", answered: false }, { kind: "question", answered: true }]);
});

function replayFixture(turn: boolean, agentPath: readonly string[]) {
  const kernel = createSessionKernel("root");
  if (turn) { kernel.request("toRuntime", { kind: "prompt", input: "hello" }); }
  kernel.request("toApp", { kind: "native", type: "item/commandExecution/requestApproval", native: { command: "echo first" } }, { id });
  kernel.respond(id, { kind: "answered", native: { decision: "decline" } });
  const first = [...kernel.records()];
  kernel.request("toApp", { kind: "native", type: "item/tool/requestUserInput", native: prompt }, { id, agentPath });
  const pending = [...kernel.records()];
  kernel.frame({ type: "serverRequest/resolved", native: { requestId: id }, events: [{ kind: "app_request_cancelled", requestId: id }] }, { agentPath });
  return { first, pending, records: kernel.records() };
}

function checkpoints(turn: boolean, agentPath: readonly string[]) {
  const { first, pending, records } = replayFixture(turn, agentPath);
  const checkpoint = viewOf(first);
  const waiting = reduceSessionView(checkpoint, pending);
  const final = reduceSessionView(waiting, records);
  const incremental = records.reduce((view, record) => reduceSessionView(view, record), initialSessionView());
  return { checkpoint, waiting, final, incremental, replayed: viewOf(records) };
}

test.each([
  { turn: true, agentPath: [] },
  { turn: true, agentPath: ["child"] },
  { turn: false, agentPath: [] },
  { turn: false, agentPath: ["child"] },
])("reused IDs preserve both bodies and independent outcomes (turn $turn, path $agentPath)", ({ turn, agentPath }) => {
  const { checkpoint, waiting, final, incremental, replayed } = checkpoints(turn, agentPath);
  const original = { path: [], kind: "approval", text: "echo first", answered: true, cancelled: false };
  const next = { path: agentPath, kind: "question", text: "Which color?", answered: false, cancelled: false };
  expect(displayed(checkpoint)).toEqual([original]);
  expect(displayed(waiting)).toEqual([original, next]);
  expect(waiting.pendingRequests).toMatchObject([{ requestId: id, type: "item/tool/requestUserInput", agentPath, body: prompt }]);
  expect(displayed(final)).toEqual([original, { ...next, cancelled: true }]);
  expect(final.pendingRequests).toEqual([]);
  expect(displayed(replayed)).toEqual(displayed(final));
  expect(displayed(incremental)).toEqual(displayed(final));
});
