import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { appRequestKind, appRequestText, approvalOf, userQuestionOf } from "../packages/oar/src/observe/index.js";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import { createKapProjection, projectKapFrame } from "../packages/oar/src/runtimes/kimi/kap-projection.js";
import { createMuseUserInputHandler } from "../packages/oar/src/runtimes/muse/user-questions.js";
import { asRecord, parseJson, type JsonRecord } from "../packages/oar/src/shared/json.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { createUserQuestions } from "../packages/oar/src/shared/user-questions.js";
import { stubMuseClient } from "./fixtures/app-request-observer.js";

// The captured KAP messages include option IDs, reconnect replay and native
// answer echoes. Exercise exactly the pending WS bodies OAR exposes to hosts.
function interaction(n: number): JsonRecord {
  const wire = readFileSync(new URL("../experiments/kimi-kap-wire/wire-samples.jsonl", import.meta.url), "utf8");
  for (const line of wire.split("\n")) {
    const message = asRecord(parseJson(line));
    if (message?.case === "interactions" && message.n === n && message.type === "ws.recv") {
      const body = asRecord(message.body);
      if (body?.type === "interaction" && body.status === "pending") { return body; }
    }
  }
  throw new Error(`Missing KAP interaction sample ${String(n)}`);
}

test("KAP approval text matches the recorded action, with the full input available to a host", () => {
  const body = interaction(83);
  const type = "interaction/approval";
  expect(appRequestKind(type)).toBe("approval");
  expect(appRequestText(type, body)).toBe("Writing <PROBE>/project/W409_APPROVE.txt");
  expect(approvalOf(type, body)?.action).toMatchObject({
    title: appRequestText(type, body),
    toolName: "Write",
    toolCallId: "call_W409_APPROVE",
    input: { kind: "file_io", operation: "write", path: "<PROBE>/project/W409_APPROVE.txt" },
  });
  expect(userQuestionOf(type, body)).toBeNull();
});

test("KAP question projection reads the same prompt before and after native resubscription", () => {
  const body = interaction(25);
  const type = "interaction/question";
  expect(appRequestKind(type)).toBe("question");
  expect(approvalOf(type, body)).toBeNull();
  expect(appRequestText(type, body)).toBe("Select a test color");
  const prompt = userQuestionOf(type, body);
  expect(prompt).toEqual({ questions: [{
    id: "q_0", header: "Color", question: "Select a test color",
    options: [{ label: "Red", description: "red" }, { label: "Blue", description: "blue" }],
    multiSelect: false, allowOther: true, secret: false,
  }] });
  expect(userQuestionOf(type, interaction(37))).toEqual(prompt);
});

test("KAP preserves order and independent selection rules across a multi-question request", () => {
  const type = "interaction/question";
  const body = { request: { questions: [
    { id: "a", question: "Which targets?", multi_select: true, allow_other: false, options: [{ id: "debug", label: "Debug" }] },
    { id: "b", question: "Anything else?", multi_select: false, allow_other: true },
  ] } };
  expect(appRequestText(type, body)).toBe("Which targets?\nAnything else?");
  expect(userQuestionOf(type, body)?.questions).toMatchObject([
    { id: "a", multiSelect: true, allowOther: false, options: [{ label: "Debug" }] },
    { id: "b", multiSelect: false, allowOther: true },
  ]);
});

const muse = {
  userInputId: "ask",
  questions: [
    { id: "color", question: "Which colors?", selection: { mode: "multiple" }, options: [{ label: "Red" }, { label: "Blue" }] },
    { id: "note", question: "Any notes?" },
  ],
};

function museRequest(type: "userInput/request" | "userInput/requested") {
  const kernel = createSessionKernel("muse");
  const { client, sent } = stubMuseClient();
  const questions = createUserQuestions(kernel);
  const handler = createMuseUserInputHandler(kernel, client, kernel.sessionId, questions);
  handler.onRequested(muse, type);
  handler.onRequested(muse, type === "userInput/request" ? "userInput/requested" : "userInput/request");
  return { kernel, sent, questions };
}

function pendingMuseQuestion(kernel: ReturnType<typeof createSessionKernel>, type: string): string {
  const requests = viewOf(kernel.records()).pendingRequests;
  expect(requests).toMatchObject([{ type }]);
  const [pending] = requests;
  if (pending === undefined) { throw new Error("Expected pending question"); }
  expect(appRequestKind(pending.type, pending.body)).toBe("question");
  expect(appRequestText(pending.type, pending.body)).toBe("Which colors?\nAny notes?");
  expect(approvalOf(pending.type, pending.body)).toBeNull();
  expect(userQuestionOf(pending.type, pending.body)?.questions).toMatchObject([{ id: "color", multiSelect: true }, { id: "note" }]);
  return pending.requestId;
}

test.each(["userInput/request", "userInput/requested"] as const)("Muse %s has one pending question, visible and answerable by its OAR ID", async type => {
  const { kernel, sent, questions } = museRequest(type);
  const id = pendingMuseQuestion(kernel, type);
  const result = await questions.answer(id, { kind: "answered", answers: {
    color: { selected: ["Blue", "Red"] }, note: { text: "Thanks" },
  } });
  expect(result.kind).toBe("answered");
  expect(sent).toMatchObject([{ method: "userInput/answer", params: {
    userInputId: "ask", answers: [{ questionId: "color", selectedLabels: ["Blue", "Red"] }, { questionId: "note", freeText: "Thanks" }],
  } }]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
});

test.each([undefined, null, "broken", [], { questions: [] }])("Claude keeps AskUserQuestion out of approvalOf with input %j", input => {
  const body = { request: { tool_name: "AskUserQuestion", input } };
  expect(appRequestKind("can_use_tool", body)).toBe("question");
  expect(appRequestText("can_use_tool", body)).toBe("AskUserQuestion");
  expect(approvalOf("can_use_tool", body)).toBeNull();
  expect(userQuestionOf("can_use_tool", body)).toBeNull();
});

const partial = { questions: [{ id: "q", question: "Visible?" }, null] };

test.each([
  ["item/tool/requestUserInput", partial],
  ["userInput/request", partial],
  ["userInput/requested", partial],
  ["interaction/question", { request: partial }],
  ["can_use_tool", { request: { tool_name: "AskUserQuestion", input: partial } }],
] as const)("%s never projects a subset of the questions", (type, body) => {
  expect(appRequestKind(type, body)).toBe("question");
  expect(userQuestionOf(type, body)).toBeNull();
  expect(appRequestText(type, body)).toBe(type === "can_use_tool" ? "AskUserQuestion" : undefined);
  expect(approvalOf(type, body)).toBeNull();
});

test("unknown interaction names stay unclassified even with a familiar request body", () => {
  const body = interaction(25);
  expect(appRequestKind("interaction/other", body)).toBe("unknown");
  expect(appRequestText("interaction/other", body)).toBeUndefined();
  expect(userQuestionOf("interaction/other", body)).toBeNull();
  expect(approvalOf("interaction/other", body)).toBeNull();
});

test("Morph shows the requested tool without inventing a host decision menu", () => {
  const body = { approval_request_id: "apr-1", tool_name: "skill_install" };
  expect(appRequestKind("approval", body)).toBe("approval");
  expect(appRequestText("approval", body)).toBe("skill_install");
  expect(appRequestText("approval", { approval_request_id: "apr-1" })).toBeUndefined();
  expect(approvalOf("approval", body)).toBeNull();
});

test.each([undefined, null, 1, "", "Approval", "custom"])("KAP keeps a pending interaction of kind %j raw without claiming the ID", kind => {
  const state = createKapProjection("sess-1");
  const native = { type: "interaction", agent_id: "main", interaction_id: "id", kind, status: "pending" };
  const result = projectKapFrame(state, native, { manualCompactionActive: false });
  expect(result.pendingInteraction).toBeUndefined();
  expect(result.skipFrame).not.toBe(true);
  expect(result.body).toMatchObject({ type: "interaction", native, events: [] });
  const valid = { ...native, kind: "question" };
  expect(projectKapFrame(state, valid, { manualCompactionActive: false }).pendingInteraction).toMatchObject({ interactionId: "id", kind: "question" });
  expect(projectKapFrame(state, valid, { manualCompactionActive: false }).pendingInteraction).toBeUndefined();
});

test.each(["", "   "])("KAP does not target an interaction with blank ID %j", id => {
  const state = createKapProjection("sess-1");
  const native = { type: "interaction", agent_id: "main", interaction_id: id, kind: "approval", status: "pending" };
  const result = projectKapFrame(state, native, { manualCompactionActive: false });
  expect(result.pendingInteraction).toBeUndefined();
  expect(result.skipFrame).not.toBe(true);
});
