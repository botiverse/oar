/* oxlint-disable eslint/max-statements -- Exercise withdrawal, the wire result, and a second answer in each race. */
import { expect, test, vi } from "vitest";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { approvalControl } from "../packages/oar/src/shared/approval-answer.js";
import { createAcpApprovals } from "../packages/oar/src/shared/acp/approvals.js";
import { createKapApprovalHandler } from "../packages/oar/src/runtimes/kimi/kap-approvals.js";
import type { KapPendingInteraction } from "../packages/oar/src/runtimes/kimi/kap-projection-state.js";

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
