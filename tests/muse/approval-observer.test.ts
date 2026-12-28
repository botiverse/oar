import { expect, test } from "vitest";
import { createMuseApprovals } from "../../packages/oar/src/runtimes/muse/approvals.js";
import { handleMuseServerRequest } from "../../packages/oar/src/runtimes/muse/rpc-control.js";
import { createMuseUserInputHandler } from "../../packages/oar/src/runtimes/muse/user-questions.js";
import { createSessionKernel, type SessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { attachSyncAnswer, stubMuseClient } from "../fixtures/app-request-observer.js";
import { observedArray, observedObject } from "../fixtures/approval-record.js";

function museStage(sourceIndex = 2) {
  return {
    approvalId: "approval-1",
    currentRequirementId: { approvalId: "approval-1", sourceIndex },
    subagentOrigin: { childSessionId: "child" },
    availableChoices: [
      { choiceId: "grant", decision: "approved", scope: "once" },
      { choiceId: "persist", decision: "approvedForSession", scope: "session" },
      { choiceId: "deny", decision: "denied", scope: "once" },
    ],
  };
}

function editStage(kernel: SessionKernel): () => boolean {
  let changed = false;
  kernel.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    const params = observedObject(record.body.native);
    params.approvalId = "different";
    observedObject(params.currentRequirementId).approvalId = "different";
    observedObject(params.currentRequirementId).sourceIndex = 3;
    observedObject(params.subagentOrigin).childSessionId = "other";
    for (const choice of observedArray(params.availableChoices).map(value => observedObject(value))) {
      choice.choiceId = `other-${String(choice.choiceId)}`;
    }
    changed = true;
  });
  return () => changed;
}

test("Muse keeps the native requirement and choices despite a synchronous edit before the receipt", async () => {
  const kernel = createSessionKernel("muse-1");
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-1", false, () => () => {}, {
    host: true,
    answered: (requestId, native, params) => kernel.respond(requestId, { kind: "answered", native }, {
      sessionId: String(observedObject(params.subagentOrigin).childSessionId),
    }),
  });
  const changed = editStage(kernel);
  const probe = attachSyncAnswer(kernel, async id => approvals.answerHost(id, { kind: "allow_once" }));
  handleMuseServerRequest(kernel, client, approvals, createMuseUserInputHandler(kernel, client, "muse-1", undefined),
    "wire-1", "approval/request", museStage());
  expect(changed()).toBe(true);
  expect(await probe.outcome()).toMatchObject({ kind: "answered", response: { sessionId: "child" } });
  expect(sent).toMatchObject([{
    method: "approval/decide",
    params: { approvalId: "approval-1", requirementId: { approvalId: "approval-1", sourceIndex: 2 }, choiceId: "grant" },
  }]);
});

test("Muse automatic decline uses the original stage and denial choice", () => {
  const kernel = createSessionKernel("muse-1");
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-1", true, () => () => {});
  const changed = editStage(kernel);
  handleMuseServerRequest(kernel, client, approvals, createMuseUserInputHandler(kernel, client, "muse-1", undefined),
    "wire-1", "approval/request", museStage());
  expect(changed()).toBe(true);
  expect(sent).toMatchObject([{
    method: "approval/decide",
    params: { approvalId: "approval-1", requirementId: { approvalId: "approval-1", sourceIndex: 2 }, choiceId: "deny" },
  }]);
});

test("Muse cannot answer a request that has not arrived yet", async () => {
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-1", false, () => () => {}, { host: true });
  const early = approvals.answerHost("r", { kind: "allow_once" });
  approvals.hold("r", museStage());
  expect(await early).toMatchObject({ kind: "rejected", code: "unknown_request" });
  expect(sent).toEqual([]);
});

test("Muse cannot apply a queued answer to a later requirement after withdrawal", async () => {
  const { client, sent } = stubMuseClient();
  const approvals = createMuseApprovals(client, "muse-1", false, () => () => {}, { host: true });
  approvals.hold("r", museStage());
  const queued = approvals.answerHost("r", { kind: "allow_once" });
  expect(approvals.resolved("approval-1")).toEqual(["r"]);
  approvals.hold("r", museStage(3));
  expect(await queued).toMatchObject({ kind: "rejected", code: "already_resolved" });
  expect(sent).toEqual([]);
  expect(await approvals.answerHost("r", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(sent).toMatchObject([{ params: { requirementId: { sourceIndex: 3 }, choiceId: "deny" } }]);
});
