/* oxlint-disable eslint/max-statements, import/max-dependencies -- Exercise withdrawal, decision-mutation isolation, wire replies, and ID reuse across all 6 approval handlers. */
import { expect, test, vi } from "vitest";
import type { ApprovalDecision } from "../packages/oar/src/contracts/approvals.js";
import { createCodexApprovals } from "../packages/oar/src/runtimes/codex/approvals.js";
import { codexServerRequests } from "../packages/oar/src/runtimes/codex/runtime-requests.js";
import { factoryAppRequests } from "../packages/oar/src/runtimes/factory/approvals.js";
import { createKapApprovalHandler } from "../packages/oar/src/runtimes/kimi/kap-approvals.js";
import type { KapPendingInteraction } from "../packages/oar/src/runtimes/kimi/kap-projection-state.js";
import { createMuseApprovals } from "../packages/oar/src/runtimes/muse/approvals.js";
import { createAcpApprovals } from "../packages/oar/src/shared/acp/approvals.js";
import { approvalControl } from "../packages/oar/src/shared/approval-answer.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { createStreamJsonApprovals } from "../packages/oar/src/shared/stream-json/approvals.js";
import { stubCodexClient, stubMuseClient } from "./fixtures/app-request-observer.js";

const acpRequest: Parameters<ReturnType<typeof createAcpApprovals>["request"]>[1] = {
  sessionId: "acp-1",
  toolCall: { toolCallId: "tool-1" },
  options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "always", kind: "allow_always", name: "Allow always" }],
};

test("malformed approval decisions cannot select an offered grant or consume the pending request", async () => {
  const kernel = createSessionKernel("acp-1");
  const approvals = createAcpApprovals(kernel);
  const control = approvalControl({ answerApproval: approvals.answer });
  const wire = approvals.request("r", acpRequest);
  const malformed: readonly unknown[] = [
    { kind: "unknown", optionId: "always" }, { optionId: "allow-once" },
    { kind: "option" }, { kind: "option", optionId: 1 }, { kind: "option", optionId: " " },
    null, [], { kind: "reject", reason: 42 },
  ];
  for (const decision of malformed) {
    // @ts-expect-error Exercise untyped host input at the public boundary.
    const result = control.answerApproval?.("r", decision);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each refusal must leave this exact request pending.
    expect(await result).toMatchObject({ kind: "rejected", requestId: "r", code: "unsupported" });
  }
  expect(kernel.records()).toEqual([]);
  expect(await control.answerApproval?.("r", { kind: "cancel" })).toMatchObject({ kind: "answered" });
  expect(await wire).toEqual({ outcome: { outcome: "cancelled" } });
});

test("ACP never sends a withdrawn approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("acp-1");
  const approvals = createAcpApprovals(kernel);
  const first = approvals.request("reuse", acpRequest);
  const submitted = approvals.answer("reuse", { kind: "allow_once" });
  approvals.withdraw("reuse");
  const second = approvals.request("reuse", { ...acpRequest, toolCall: { toolCallId: "tool-2" } });
  expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(await first).toEqual({ outcome: { outcome: "cancelled" } });
  expect(await approvals.answer("reuse", { kind: "cancel" })).toMatchObject({ kind: "answered" });
  expect(await second).toEqual({ outcome: { outcome: "cancelled" } });
});

const interaction: KapPendingInteraction = { interactionId: "reuse", kind: "approval", agentId: "main", native: { interaction_id: "reuse", kind: "approval" } };

test("KAP never sends a withdrawn approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("kimi-kap-1");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ code: 0, msg: "ok", data: { resolved: true } }));
  try {
    const approvals = createKapApprovalHandler(kernel, { origin: "http://127.0.0.1:1", token: "token" }, "kimi-kap-1", "host", new Set<string>());
    approvals.receive(interaction, { agentPath: [] });
    const submitted = approvals.answer("reuse", { kind: "allow_once" });
    approvals.withdraw("reuse");
    approvals.receive(interaction, { agentPath: [] });
    expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await approvals.answer("reuse", { kind: "reject" })).toMatchObject({ kind: "answered" });
  } finally { fetchMock.mockRestore(); }
});

test.each(["resolve", "reject"] as const)("a late KAP HTTP %s cannot settle a replacement interaction", async outcome => {
  const kernel = createSessionKernel("kimi-kap-1");
  const started = Promise.withResolvers<void>();
  const post = Promise.withResolvers<Response>();
  const fetchMock = vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async () => { started.resolve(); const response = await post.promise; return response; })
    .mockResolvedValue(Response.json({ code: 0, msg: "ok", data: { resolved: true } }));
  try {
    const pending = new Set<string>();
    const approvals = createKapApprovalHandler(kernel, { origin: "http://127.0.0.1:1", token: "token" }, "kimi-kap-1", "host", pending);
    approvals.receive(interaction, { agentPath: [] });
    const submitted = approvals.answer("reuse", { kind: "allow_once" });
    await started.promise;
    expect(approvals.withdraw("reuse", "cancelled")).toBe(true);
    approvals.receive(interaction, { agentPath: [] });
    if (outcome === "resolve") { post.resolve(Response.json({ code: 0, msg: "ok", data: { resolved: true } })); }
    else { post.reject(new Error("connection lost")); }
    expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
    expect(pending.has("reuse")).toBe(true);
    expect(kernel.records().some(record => record.kind === "response")).toBe(false);
    expect(await approvals.answer("reuse", { kind: "reject" })).toMatchObject({ kind: "answered" });
    expect(pending.size).toBe(0);
  } finally { fetchMock.mockRestore(); }
});

test("Factory Droid never sends a withdrawn approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("factory-reuse");
  const replies: { readonly id: unknown; readonly reply: unknown }[] = [];
  const approvals = factoryAppRequests(kernel, { respond: (id, reply) => { replies.push({ id, reply }); } }, "host");
  const frame = { jsonrpc: "2.0", type: "request", id: "reuse", method: "droid.request_permission", params: { options: [{ value: "proceed_once" }, { value: "cancel" }] } };
  approvals.receive(frame, "turn-1");
  const submitted = approvals.answer("reuse", { kind: "allow_once" });
  expect(approvals.withdraw("turn-1")).toEqual([{ kind: "app_request_cancelled", requestId: "reuse" }]);
  approvals.receive(frame, "turn-2");
  expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(replies).toEqual([]);
  expect(await approvals.answer("reuse", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(replies).toEqual([{ id: "reuse", reply: { result: { selectedOption: "cancel" } } }]);
});

test("Muse never sends a withdrawn approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("muse-reuse");
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-reuse", false, () => () => {}, {
    host: true,
    answered: (requestId, native) => kernel.respond(requestId, { kind: "answered", native }),
  });
  const params = {
    approvalId: "app-1",
    currentRequirementId: { approvalId: "app-1", sourceIndex: 0 },
    availableChoices: [{ choiceId: "allow-1", decision: "approved", scope: "once" }, { choiceId: "deny-1", decision: "denied", scope: "once" }],
  };
  expect(approvals.hold("reuse", params)).toBe(true);
  const submitted = approvals.answerHost("reuse", { kind: "allow_once" });
  approvals.clear();
  expect(approvals.hold("reuse", { ...params, approvalId: "app-2", currentRequirementId: { approvalId: "app-2", sourceIndex: 0 } })).toBe(true);
  expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(sent).toEqual([]);
  expect(await approvals.answerHost("reuse", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(sent).toMatchObject([{ method: "approval/decide", params: { approvalId: "app-2", choiceId: "deny-1" } }]);
});

test("stream-json never sends a withdrawn approval to a replacement with the same ID", async () => {
  const kernel = createSessionKernel("sj-reuse");
  const written: string[] = [];
  const approvals = createStreamJsonApprovals("Claude")(kernel, (line) => { written.push(line); });
  const req = { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo first" } };
  expect(approvals.hold("can_use_tool", "reuse", req)).toBe(true);
  const submitted = approvals.answer("reuse", { kind: "allow_once" });
  expect(approvals.withdraw("reuse")).toBe(true);
  expect(approvals.hold("can_use_tool", "reuse", { ...req, input: { command: "echo second" } })).toBe(true);
  expect(await submitted).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(written).toEqual([]);
  expect(await approvals.answer("reuse", { kind: "reject", reason: "nope" })).toMatchObject({ kind: "answered" });
  expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ response: { response: { behavior: "deny", message: "nope" } } });
});

function mutableReject(): { readonly decision: ApprovalDecision; readonly escalate: () => void } {
  const decision: { kind: "reject"; reason: string } = { kind: "reject", reason: "original-deny" };
  return {
    decision,
    escalate: () => {
      Reflect.set(decision, "kind", "allow_once");
      Reflect.set(decision, "reason", "mutated");
      Reflect.set(decision, "optionId", "allow-once");
    },
  };
}

test("mutating a decision object synchronously after answerApproval cannot escalate on ACP, stream-json, or Codex", async () => {
  const acp = createAcpApprovals(createSessionKernel("acp-mut"));
  const acpWire = acp.request("r1", { ...acpRequest, options: [...acpRequest.options, { optionId: "reject-once", kind: "reject_once", name: "Reject" }] });
  const m1 = mutableReject();
  const p1 = approvalControl({ answerApproval: acp.answer }).answerApproval?.("r1", m1.decision);
  m1.escalate();
  expect(await p1).toMatchObject({ kind: "answered" });
  expect(await acpWire).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });

  const sjWritten: string[] = [];
  const sj = createStreamJsonApprovals("Claude")(createSessionKernel("sj-mut"), (line) => { sjWritten.push(line); });
  sj.hold("can_use_tool", "r2", { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" } });
  const m2 = mutableReject();
  const p2 = approvalControl({ answerApproval: sj.answer }).answerApproval?.("r2", m2.decision);
  m2.escalate();
  expect(await p2).toMatchObject({ kind: "answered" });
  expect(JSON.parse(sjWritten[0] ?? "{}")).toMatchObject({ response: { response: { behavior: "deny", message: "original-deny" } } });

  const codexKernel = createSessionKernel("codex-mut");
  const codex = createCodexApprovals(codexKernel);
  const codexStub = stubCodexClient();
  codexServerRequests(codexKernel, codexStub.client, undefined, undefined, codex)("r3", "item/commandExecution/requestApproval", { command: "echo hi" });
  const m3 = mutableReject();
  const p3 = approvalControl({ answerApproval: codex.answer }).answerApproval?.("r3", m3.decision);
  m3.escalate();
  expect(await p3).toMatchObject({ kind: "answered" });
  expect(codexStub.replies).toEqual([{ id: "r3", reply: { result: { decision: "decline" } } }]);
});

test("mutating a decision object synchronously after answerApproval cannot escalate on Factory, Kimi KAP, or Muse", async () => {
  const factoryReplies: { readonly id: unknown; readonly reply: unknown }[] = [];
  const factory = factoryAppRequests(createSessionKernel("fac-mut"), { respond: (id, reply) => { factoryReplies.push({ id, reply }); } }, "host");
  factory.receive({ jsonrpc: "2.0", type: "request", id: "r4", method: "droid.request_permission", params: { options: [{ value: "proceed_once" }, { value: "cancel" }] } }, "t1");
  const m4 = mutableReject();
  const p4 = approvalControl({ answerApproval: factory.answer }).answerApproval?.("r4", m4.decision);
  m4.escalate();
  expect(await p4).toMatchObject({ kind: "answered" });
  expect(factoryReplies).toEqual([{ id: "r4", reply: { result: { selectedOption: "cancel" } } }]);

  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ code: 0, msg: "ok", data: { resolved: true } }));
  try {
    const kap = createKapApprovalHandler(createSessionKernel("kap-mut"), { origin: "http://127.0.0.1:1", token: "tok" }, "kap-mut", "host", new Set());
    kap.receive({ ...interaction, interactionId: "r5" }, { agentPath: [] });
    const m5 = mutableReject();
    const p5 = approvalControl({ answerApproval: kap.answer }).answerApproval?.("r5", m5.decision);
    m5.escalate();
    expect(await p5).toMatchObject({ kind: "answered" });
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({ kind: "approval", decision: "rejected", feedback: "original-deny" }) }));
  } finally { fetchMock.mockRestore(); }

  const museKernel = createSessionKernel("muse-mut");
  const museStub = stubMuseClient();
  const muse = createMuseApprovals(museStub.client, "muse-mut", false, () => () => {}, {
    host: true,
    answered: (requestId, native) => museKernel.respond(requestId, { kind: "answered", native }),
  });
  muse.hold("r6", {
    approvalId: "app-mut",
    currentRequirementId: { approvalId: "app-mut", sourceIndex: 0 },
    availableChoices: [{ choiceId: "allow-1", decision: "approved", scope: "once" }, { choiceId: "deny-1", decision: "denied", scope: "once", acceptsFeedback: true }],
  });
  const m6 = mutableReject();
  const p6 = approvalControl({
    answerApproval: async (id, d) => {
      const res = await muse.answerHost(id, d);
      return res.kind === "answered" && res.response !== undefined
        ? { kind: "answered", requestId: id, seq: res.response.seq, response: res.response }
        : { kind: "rejected", requestId: id, code: res.code ?? "error", reason: res.reason ?? "rejected" };
    },
  }).answerApproval?.("r6", m6.decision);
  m6.escalate();
  expect(await p6).toMatchObject({ kind: "answered" });
  expect(museStub.sent).toMatchObject([{ method: "approval/decide", params: { approvalId: "app-mut", choiceId: "deny-1", feedback: "original-deny" } }]);
});
