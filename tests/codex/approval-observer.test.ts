import { expect, test } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { observedArray, observedObject } from "../fixtures/approval-record.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { approvalParams, ask, open } from "../fixtures/codex-approvals.js";

function editMenu(session: Session): () => boolean {
  let edited = false;
  session.rawEvents(record => {
    if (record.kind !== "request" || record.body.kind !== "native") { return; }
    observedArray(observedObject(record.body.native).availableDecisions).push("acceptForSession");
    edited = true;
  });
  return () => edited;
}

test("Codex only offers native command decisions even after an observer extends the recorded menu", async () => {
  const { session, child, replies } = await open("host");
  try {
    const edited = editMenu(session);
    ask(child, 41, { params: approvalParams({ availableDecisions: ["accept", "cancel"] }) });
    expect(edited()).toBe(true);
    expect(await session.answerApproval?.("41", { kind: "option", optionId: "acceptForSession" }))
      .toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(replies).toEqual([]);
    expect(await session.answerApproval?.("41", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
    expect(replies).toEqual([{ id: 41, result: { decision: "accept" } }]);
  } finally { await session.dispose(); }
});

function editProfile(session: Session): void {
  const request = session.records().find(record => record.kind === "request" && record.id === "42");
  if (request?.kind !== "request" || request.body.kind !== "native") { throw new Error("missing approval"); }
  const prompt = approvalOf(request.body.type, request.body.native);
  const profile = observedObject(prompt?.action.input);
  observedObject(profile.network).enabled = true;
  observedArray(observedObject(profile.fileSystem).write).push("/work/other");
}

test("Codex limits a turn grant to the requested profile when a consumer edits approvalOf().action.input", async () => {
  const { session, child, replies } = await open("host");
  try {
    const permissions = { network: { enabled: false }, fileSystem: { read: ["/work/input"], write: [] } };
    ask(child, 42, { method: "item/permissions/requestApproval", params: approvalParams({ permissions }) });
    editProfile(session);
    const answer = await session.answerApproval?.("42", { kind: "allow_once" });
    expect(answer).toMatchObject({ kind: "answered", response: { body: { native: { result: { permissions, scope: "turn" } } } } });
    expect(replies).toEqual([{ id: 42, result: { permissions, scope: "turn" } }]);
  } finally { await session.dispose(); }
});

function editRefusal(session: Session): void {
  const refused = session.records().find(record => record.kind === "response" && record.requestId === "1" && record.body.kind === "answered");
  if (refused?.kind !== "response" || refused.body.kind !== "answered") { throw new Error("missing refusal"); }
  const result = observedObject(observedObject(refused.body.native).result);
  observedObject(result.permissions).network = { enabled: true };
}

test("an edited automatic refusal cannot become another Codex session's reply", async () => {
  const first = await open("decline");
  const second = await open("decline");
  try {
    const method = "item/permissions/requestApproval";
    ask(first.child, 1, { method });
    editRefusal(first.session);
    ask(second.child, 1, { method });
    expect(second.replies).toEqual([{ id: 1, result: { permissions: {} } }]);
    expect(first.replies).toEqual([{ id: 1, result: { permissions: {} } }]);
  } finally {
    await Promise.all([first.session.dispose(), second.session.dispose()]);
  }
});
