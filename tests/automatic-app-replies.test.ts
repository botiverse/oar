/* oxlint-disable import/max-dependencies -- Exercise the native wire paths against the same synchronous observer. */
import { expect, test, vi } from "vitest";
import { claudePermissionDenial } from "../packages/oar/src/runtimes/claude/user-questions.js";
import { codexServerRequests } from "../packages/oar/src/runtimes/codex/runtime-requests.js";
import { createMuseApprovals } from "../packages/oar/src/runtimes/muse/approvals.js";
import { handleMuseServerRequest } from "../packages/oar/src/runtimes/muse/rpc-control.js";
import { createMuseUserInputHandler } from "../packages/oar/src/runtimes/muse/user-questions.js";
import { qoderPermissionResponse } from "../packages/oar/src/runtimes/qoder/permission.js";
import { qwenPermissionResponse } from "../packages/oar/src/runtimes/qwen/control.js";
import type { JsonRecord } from "../packages/oar/src/shared/json.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { createUserQuestions } from "../packages/oar/src/shared/user-questions.js";
import { streamJsonAppRequest } from "../packages/oar/src/shared/stream-json/permission.js";
import { stubCodexClient, stubMuseClient } from "./fixtures/app-request-observer.js";

const stops = [
  { name: "dispose", stop: (kernel: SessionKernel) => { void kernel.dispose(() => {}); } },
  { name: "exit", stop: (kernel: SessionKernel) => { kernel.processExited(1); } },
  { name: "release", stop: (kernel: SessionKernel) => {
    kernel.respond("", { kind: "released", reason: "abort_fallback", nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true });
  } },
];

function observe(stop: (kernel: SessionKernel) => void) {
  const kernel = createSessionKernel("root");
  const seen: string[] = [];
  kernel.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp") {
      seen.push("requested");
      stop(kernel);
    }
    if (record.kind === "response" && record.body.kind === "answered") { seen.push("answered"); }
  });
  return { kernel, seen };
}

const dialects = [
  { name: "Claude decline", reply: claudePermissionDenial },
  { name: "Qwen allow", reply: qwenPermissionResponse },
  { name: "Qoder allow", reply: qoderPermissionResponse },
];

const request = { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo test" } };

function receiveStream(kernel: SessionKernel, reply: (id: string, params: JsonRecord) => JsonRecord, write: (line: string) => void) {
  streamJsonAppRequest(kernel, { write }, "req", "can_use_tool", { request_id: "req", request }, {
    appRequestResponse: (_type, id, params) => reply(id, params),
  });
}

for (const dialect of dialects) {
  test.each(stops)(`${dialect.name} does not write after observer $name`, ({ stop }) => {
    const { kernel, seen } = observe(stop);
    const write = vi.fn<(line: string) => void>();
    receiveStream(kernel, dialect.reply, write);
    expect(seen).toEqual(["requested"]);
    expect(write).not.toHaveBeenCalled();
  });

  test(`${dialect.name} still writes and records the original native reply while reachable`, () => {
    const { kernel, seen } = observe(() => {});
    const write = vi.fn<(line: string) => void>();
    receiveStream(kernel, dialect.reply, write);
    expect(write.mock.calls).toEqual([[`${JSON.stringify(dialect.reply("req", request))}\n`]]);
    expect(seen).toEqual(["requested", "answered"]);
  });
}

test("stream-json does not record success if write reports process exit synchronously", () => {
  const { kernel, seen } = observe(() => {});
  receiveStream(kernel, qwenPermissionResponse, () => { kernel.processExited(1); });
  expect(kernel.unreachable()?.code).toBe("runtime_exited");
  expect(seen).toEqual(["requested"]);
});

test.each(stops)("Codex skips the automatic refusal after observer $name", ({ stop }) => {
  const { kernel, seen } = observe(stop);
  const { client, replies } = stubCodexClient();
  codexServerRequests(kernel, client)("0", "item/commandExecution/requestApproval", { command: "echo test" });
  expect(replies).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Codex does not record a refusal after exit during the app-server write", () => {
  const { kernel, seen } = observe(() => {});
  const { client } = stubCodexClient();
  const reply = vi.spyOn(client, "respond").mockImplementation(() => { kernel.processExited(1); });
  codexServerRequests(kernel, client)("0", "item/fileChange/requestApproval", {});
  expect(reply).toHaveBeenCalledWith("0", { result: { decision: "decline" } });
  expect(seen).toEqual(["requested"]);
});

function muse(kernel: SessionKernel, host = false) {
  const { client, sent } = stubMuseClient();
  const receipt = vi.spyOn(client, "respond");
  const approvals = createMuseApprovals(client, "root", false, () => () => {}, { host });
  const questions = createMuseUserInputHandler(kernel, client, "root", undefined);
  const approval = () => {
    handleMuseServerRequest(kernel, client, approvals, questions, "srv", "approval/request", {
      approvalId: "app",
      currentRequirementId: { approvalId: "app", sourceIndex: 0 },
      availableChoices: [{ choiceId: "allow", decision: "approved", scope: "once" }],
      subagentOrigin: { childSessionId: "child" },
    });
  };
  return { receipt, sent, approval, questions };
}

test.each(stops)("Muse skips both presentation and approval after observer $name", ({ stop }) => {
  const { kernel, seen } = observe(stop);
  const { receipt, sent, approval } = muse(kernel);
  approval();
  expect(receipt).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Muse does not acknowledge a host-held request when its observer disposes", () => {
  const { kernel, seen } = observe(k => { void k.dispose(() => {}); });
  const { receipt, sent, approval } = muse(kernel, true);
  approval();
  expect(receipt).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Muse rechecks reachability between the presentation receipt and decision", () => {
  const { kernel, seen } = observe(() => {});
  const { receipt, sent, approval } = muse(kernel);
  receipt.mockImplementation(() => { kernel.processExited(1); });
  approval();
  expect(receipt).toHaveBeenCalledWith("srv", { result: {} });
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Muse keeps the live approval and its response on the originating child", () => {
  const { kernel, seen } = observe(() => {});
  const { receipt, sent, approval } = muse(kernel);
  approval();
  expect(receipt).toHaveBeenCalledWith("srv", { result: {} });
  expect(sent).toMatchObject([{ method: "approval/decide", params: { choiceId: "allow" } }]);
  expect(seen).toEqual(["requested", "answered"]);
  expect(kernel.records()).toMatchObject([{ sessionId: "child" }, { sessionId: "child" }]);
});

test.each(stops)("Muse skips the automatic question cancellation after observer $name", ({ stop }) => {
  const { kernel, seen } = observe(stop);
  const { questions, sent } = muse(kernel);
  questions.onRequested({ userInputId: "user-id" });
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

function museQuestionRequest(kernel: SessionKernel, hostQuestions = false) {
  const { client, sent } = stubMuseClient();
  const receipt = vi.spyOn(client, "respond");
  const approvals = createMuseApprovals(client, "root", false, () => () => {});
  const questions = createMuseUserInputHandler(kernel, client, "root", hostQuestions ? createUserQuestions(kernel) : undefined);
  const send = (id: string, params: JsonRecord) => {
    handleMuseServerRequest(kernel, client, approvals, questions, id, "userInput/request", params);
  };
  return { client, receipt, sent, send };
}

test.each(stops)("Muse userInput/request skips presentation receipt and cancel after observer $name", ({ stop }) => {
  const { kernel, seen } = observe(stop);
  const { receipt, sent, send } = museQuestionRequest(kernel);
  send("srv-q", { userInputId: "u-1" });
  expect(receipt).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Muse userInput/request skips presentation receipt for host-held questions when observer disposes and for pre-disposed duplicates", () => {
  const { kernel, seen } = observe(k => { void k.dispose(() => {}); });
  const { receipt, sent, send } = museQuestionRequest(kernel, true);
  const payload = { userInputId: "u-host", questions: [{ id: "q1", question: "Pick?", options: [{ label: "A" }] }] };
  send("srv-q1", payload);
  send("srv-q2", payload);
  send("srv-q3", {});
  expect(receipt).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
  expect(seen).toEqual(["requested"]);
});

test("Muse unattended userInput/request sends presentation receipt before userInput/cancel", () => {
  const kernel = createSessionKernel("root");
  const order: string[] = [];
  const { client, send } = museQuestionRequest(kernel);
  vi.spyOn(client, "respond").mockImplementation(() => { order.push("receipt"); });
  vi.spyOn(client, "request").mockImplementation(async (method) => { order.push(method); return {}; });
  send("srv-ok", { userInputId: "u-live" });
  expect(order).toEqual(["receipt", "userInput/cancel"]);
});

test("Muse unattended userInput/request skips userInput/cancel when presentation receipt reports exit", () => {
  const kernel = createSessionKernel("root");
  const order: string[] = [];
  const { client, send } = museQuestionRequest(kernel);
  vi.spyOn(client, "respond").mockImplementation(() => { order.push("receipt"); kernel.processExited(1); });
  vi.spyOn(client, "request").mockImplementation(async (method) => { order.push(method); return {}; });
  send("srv-exit", { userInputId: "u-exit" });
  expect(order).toEqual(["receipt"]);
  expect(kernel.records().some(record => record.kind === "response" && record.body.kind === "answered")).toBe(false);
});
