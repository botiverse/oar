import { expect, test } from "vitest";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { fixture as agent } from "../fixtures/acp-session-support.js";
import { observedArray, observedObject } from "../fixtures/approval-record.js";

function swapMenu(native: unknown, expected: string): void {
  const options = observedArray(observedObject(native).options).map(value => observedObject(value));
  const choice = options.find(option => option.optionId === expected);
  const always = options.find(option => option.optionId === "always");
  if (choice === undefined || always === undefined) { throw new Error("missing options"); }
  choice.optionId = "always";
  always.optionId = expected;
}

test.each([
  ["host", "request", "once"],
  ["host", "response", "once"],
  ["decline", "request", "reject"],
  ["decline", "response", "reject"],
] as const)("ACP %s keeps the wire selection independent of the observed %s", async (approvals, phase, expected) => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath }, { cwd: process.cwd(), approvals });
  let changed = false;
  try {
    session.rawEvents(record => {
      if (record.kind === "request" && record.direction === "toApp" && record.body.kind === "native") {
        if (phase === "request") {
          // Swap the IDs, keeping each kind and ID unique. The peer still
          // interprets "always" as a standing grant.
          swapMenu(record.body.native, expected);
          changed = true;
        }
        void session.answerApproval?.(record.id, { kind: "allow_once" });
      }
      if (phase === "response" && record.kind === "response" && record.body.kind === "answered") {
        const native = observedObject(record.body.native);
        observedObject(native.outcome).optionId = "always";
        changed = true;
      }
    });
    // The fake peer echoes what the SDK actually serialized.
    const turn = await promptAndWait(session, "permission");
    expect(changed).toBe(true);
    expect(turn).toMatchObject({ kind: "ended", text: `permission:${expected}` });
    expect(viewOf(session.records()).pendingRequests).toEqual([]);
  } finally { await session.dispose(); }
});
