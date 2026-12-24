/* oxlint-disable import/max-dependencies -- Cross-runtime regression exercises all approval and user-question adapters in one suite. */
import { expect, test, vi } from "vitest";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import type { AppServerClient } from "../packages/oar/src/runtimes/codex/app-server-client.js";
import { createCodexApprovals } from "../packages/oar/src/runtimes/codex/approvals.js";
import { codexServerRequests } from "../packages/oar/src/runtimes/codex/runtime-requests.js";
import { createMuseApprovals } from "../packages/oar/src/runtimes/muse/approvals.js";
import type { MspClient } from "../packages/oar/src/runtimes/muse/msp-client.js";
import { handleMuseServerRequest } from "../packages/oar/src/runtimes/muse/rpc-control.js";
import { createMuseUserInputHandler } from "../packages/oar/src/runtimes/muse/user-questions.js";
import { createAcpApprovals } from "../packages/oar/src/shared/acp/approvals.js";
import { createKapApprovalHandler } from "../packages/oar/src/runtimes/kimi/kap-approvals.js";
import type { KapPendingInteraction } from "../packages/oar/src/runtimes/kimi/kap-projection-state.js";
import type { JsonRecord } from "../packages/oar/src/shared/json.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { streamJsonAppRequest } from "../packages/oar/src/shared/stream-json/permission.js";
import { createStreamJsonApprovals } from "../packages/oar/src/shared/stream-json/approvals.js";
import { createUserQuestions } from "../packages/oar/src/shared/user-questions.js";

interface SyncObserverProbe<T> {
  readonly seen: string[];
  readonly requestId: () => string;
  readonly outcome: () => Promise<T>;
}

function attachSyncAnswer<T>(kernel: SessionKernel, answer: (requestId: string) => Promise<T>): SyncObserverProbe<T> {
  const outcomes: Promise<T>[] = [];
  let capturedId = "";
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.direction === "toApp") {
      capturedId = record.id;
      outcomes.push(answer(record.id));
    }
  });
  const seen: string[] = [];
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.direction === "toApp") { seen.push(`request:${record.id}`); }
    if (record.kind === "response") { seen.push(`response:${record.requestId}`); }
  });
  return {
    seen,
    requestId: () => capturedId,
    outcome: async () => {
      const [pending] = outcomes;
      if (pending === undefined) { throw new Error("expected observer to capture a toApp request"); }
      return pending;
    },
  };
}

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

function stubMuseClient(): { readonly client: MspClient; readonly sent: { readonly method: string; readonly params: JsonRecord | undefined }[] } {
  const sent: { readonly method: string; readonly params: JsonRecord | undefined }[] = [];
  const client: MspClient = {
    spawned: Promise.resolve(),
    exited: Promise.resolve(0),
    rootPid: () => undefined,
    observeCancellation: async () => { throw new Error("unused"); },
    request: vi.fn(async (method: string, params?: JsonRecord) => {
      sent.push({ method, params });
      return { status: "accepted", terminal: true };
    }),
    notify: () => {},
    respond: () => {},
    handle: () => {},
    mark: () => {},
    onExit: () => {},
    close: async () => {},
    kill: () => {},
    resources: async () => null,
  };
  return { client, sent };
}

const sampleQuestions = [{ id: "k1", header: "Pick", question: "Continue?", options: [{ label: "Yes", description: "Proceed" }] }];

test("Codex answerApproval succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("thread-1");
  const approvals = createCodexApprovals(kernel);
  const { client, replies } = stubCodexClient();
  const probe = attachSyncAnswer(kernel, async (id) => approvals.answer(id, { kind: "allow_once" }));

  codexServerRequests(kernel, client, undefined, undefined, approvals)("0", "item/commandExecution/requestApproval", {
    threadId: "thread-1", turnId: "turn-1", itemId: "item-1", command: "echo hi", availableDecisions: ["accept", "decline", "cancel"],
  });

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "0" });
  expect(replies).toEqual([{ id: "0", reply: { result: { decision: "accept" } } }]);
  expect(probe.seen).toEqual(["request:0", "response:0"]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await approvals.answer("0", { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("Muse answerApproval succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("muse-1");
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-1", false, () => () => {}, {
    host: true,
    answered: (requestId, native) => kernel.respond(requestId, { kind: "answered", native }),
  });
  const probe = attachSyncAnswer(kernel, async (id) => approvals.answerHost(id, { kind: "allow_once" }));

  handleMuseServerRequest(kernel, client, approvals, createMuseUserInputHandler(kernel, client, "muse-1", undefined), "srv-1", "approval/request", {
    approvalId: "app-1",
    currentRequirementId: { approvalId: "app-1", sourceIndex: 0 },
    availableChoices: [{ choiceId: "allow-1", decision: "approved", scope: "once" }],
  });

  expect(await probe.outcome()).toMatchObject({ kind: "answered" });
  expect(sent).toMatchObject([{ method: "approval/decide", params: { approvalId: "app-1", choiceId: "allow-1" } }]);
  expect(probe.seen).toEqual([`request:${probe.requestId()}`, `response:${probe.requestId()}`]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await approvals.answerHost(probe.requestId(), { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

const acpRequest: Parameters<ReturnType<typeof createAcpApprovals>["request"]>[1] = {
  sessionId: "acp-1",
  toolCall: { toolCallId: "tool-1" },
  options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }],
};

test("ACP answerApproval succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("acp-1");
  const approvals = createAcpApprovals(kernel);
  const probe = attachSyncAnswer(kernel, async (id) => approvals.answer(id, { kind: "allow_once" }));
  const wirePromise = approvals.request("acp-req-1", acpRequest);
  kernel.request("toApp", { kind: "native", type: "session/request_permission", native: acpRequest }, { id: "acp-req-1" });

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "acp-req-1" });
  expect(await wirePromise).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  expect(probe.seen).toEqual(["request:acp-req-1", "response:acp-req-1"]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await approvals.answer("acp-req-1", { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

/* oxlint-disable-next-line max-statements -- Observe one request, replace it before dispatch, then answer the replacement. */
test("Codex never sends an observer's approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("thread-1");
  const approvals = createCodexApprovals(kernel);
  const { client, replies } = stubCodexClient();
  const receive = codexServerRequests(kernel, client, undefined, undefined, approvals);
  const submitted: ReturnType<typeof approvals.answer>[] = [];
  const stop = kernel.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp") { submitted.push(approvals.answer(record.id, { kind: "allow_once" })); }
  });
  receive("0", "item/commandExecution/requestApproval", { command: "echo first" });
  stop();
  expect(approvals.withdraw("0")).toBe(true);
  receive("0", "item/commandExecution/requestApproval", { command: "echo replacement" });
  expect(await submitted[0]).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(replies).toEqual([]);
  expect(await approvals.answer("0", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(replies).toEqual([{ id: "0", reply: { result: { decision: "decline" } } }]);
});

/* oxlint-disable-next-line max-statements -- The synchronous observer regression keeps the full request/response assertions together. */
test("Kimi KAP answerApproval succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("kimi-kap-1");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ code: 0, msg: "ok", data: { resolved: true } }));
  try {
    const approvals = createKapApprovalHandler(kernel, { origin: "http://127.0.0.1:1", token: "token" }, "kimi-kap-1", "host", new Set<string>());
    const probe = attachSyncAnswer(kernel, async (id) => approvals.answer(id, { kind: "option", optionId: "approved" }));
    const interaction: KapPendingInteraction = { interactionId: "interaction-1", kind: "approval", agentId: "main", native: { interaction_id: "interaction-1", kind: "approval" } };
    approvals.receive(interaction, { agentPath: [] });
    expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "interaction-1" });
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:1/api/v1/sessions/kimi-kap-1/interactions/interaction-1", expect.objectContaining({ body: JSON.stringify({ kind: "approval", decision: "approved" }) }));
    expect(probe.seen).toEqual(["request:interaction-1", "response:interaction-1"]);
    expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});

test("Claude stream-json answerApproval succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("claude-a");
  const written: string[] = [];
  const approvals = createStreamJsonApprovals("Claude")(kernel, (line) => { written.push(line); });
  const probe = attachSyncAnswer(kernel, async (id) => approvals.answer(id, { kind: "allow_once" }));

  streamJsonAppRequest(
    kernel,
    { write: (line: string): void => { written.push(line); } },
    "req-a",
    "can_use_tool",
    {
      request_id: "req-a",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "tool-a",
        input: { command: "echo ok" },
      },
    },
    {},
    undefined,
    approvals,
  );

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "req-a" });
  expect(written).toEqual([
    `${JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "req-a",
        response: { behavior: "allow", updatedInput: { command: "echo ok" } },
      },
    })}\n`,
  ]);
  expect(probe.seen).toEqual(["request:req-a", "response:req-a"]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await approvals.answer("req-a", { kind: "reject" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("Codex answerQuestion succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("thread-q");
  const questions = createUserQuestions(kernel);
  const { client, replies } = stubCodexClient();
  const probe = attachSyncAnswer(kernel, async (id) => questions.answer(id, { kind: "declined" }));

  codexServerRequests(kernel, client, questions)("q-1", "item/tool/requestUserInput", { itemId: "item-q", questions: sampleQuestions });

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "q-1" });
  expect(replies).toEqual([{ id: "q-1", reply: { result: { answers: {} } } }]);
  expect(probe.seen).toEqual(["request:q-1", "response:q-1"]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await questions.answer("q-1", { kind: "declined" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("Muse answerQuestion succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("muse-q");
  const questions = createUserQuestions(kernel);
  const { client, sent } = stubMuseClient();
  const probe = attachSyncAnswer(kernel, async (id) => questions.answer(id, { kind: "declined" }));

  createMuseUserInputHandler(kernel, client, "muse-q", questions).onRequested({ userInputId: "u-1", questions: sampleQuestions });

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: probe.requestId() });
  expect(sent).toMatchObject([{ method: "userInput/cancel", params: { sessionId: "muse-q", userInputId: "u-1" } }]);
  expect(probe.seen).toEqual([`request:${probe.requestId()}`, `response:${probe.requestId()}`]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await questions.answer(probe.requestId(), { kind: "declined" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});

test("stream-json answerQuestion succeeds when called synchronously from a rawEvents observer", async () => {
  const kernel = createSessionKernel("claude-q");
  const questions = createUserQuestions(kernel);
  const written: string[] = [];
  const probe = attachSyncAnswer(kernel, async (id) => questions.answer(id, { kind: "declined" }));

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
    { questionReply: (id) => ({ type: "control_response", response: { request_id: id, subtype: "error" } }) },
    questions,
  );

  expect(await probe.outcome()).toMatchObject({ kind: "answered", requestId: "req-q" });
  expect(written).toEqual([`${JSON.stringify({ type: "control_response", response: { request_id: "req-q", subtype: "error" } })}\n`]);
  expect(probe.seen).toEqual(["request:req-q", "response:req-q"]);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  expect(await questions.answer("req-q", { kind: "declined" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
});
