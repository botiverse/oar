/* oxlint-disable eslint/max-statements -- Keep the mutation and its observed consequence together. */
import { expect, test } from "vitest";
import type { Session } from "../packages/oar/src/contracts/session.js";
import { newSessionLinks } from "../packages/oar/src/shared/session-links.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { observedArray, observedObject } from "./fixtures/approval-record.js";

function minimalSession(kernel: SessionKernel): Session {
  return sealSession({
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, attribution: "opaque", images: true },
    prompt: async () => { await Promise.resolve(); throw new Error("unused"); },
    queue: async () => { await Promise.resolve(); throw new Error("unused"); },
    abort: async () => { await Promise.resolve(); throw new Error("unused"); },
    dispose: async () => { await kernel.dispose(async () => { await Promise.resolve(); }); },
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
  });
}

test("status values and nested stop evidence are snapshots", () => {
  const kernel = createSessionKernel("root");
  const session = minimalSession(kernel);
  kernel.request("toRuntime", { kind: "prompt", input: "hold", inputId: "11111111-1111-4111-8111-111111111111" });
  const abort = kernel.request("toRuntime", { kind: "abort" });
  const first = session.status();
  expect(first.value.kind).toBe("running");
  if (first.value.kind !== "running") { throw new Error("expected running status"); }
  expect(first.value.stop).toMatchObject({ abortedOnExit: false, pendingAbortIds: [abort.id] });
  observedObject(first.value.stop).abortedOnExit = true;
  observedObject(first.value).kind = "idle";
  const second = session.status();
  expect(second.value.kind).toBe("running");
  expect(second.value.kind === "running" ? second.value.stop?.abortedOnExit : undefined).toBe(false);
  kernel.respond("", { kind: "exited", code: 1 });
  expect(session.status().value).toMatchObject({ kind: "idle", lastTurnOutcome: { kind: "failed", failure: "runtime_exited" } });
});

test("graph() returns a snapshot that callers cannot use to forge lineage", () => {
  const kernel = createSessionKernel("root");
  const graph = kernel.graph();
  observedArray(graph.edges).push({ parent: "root", child: "ghost", via: "tool_call" });
  observedArray(graph.nodes).push({ id: "ghost" });
  expect(kernel.graph().edges).toEqual([]);
  expect(newSessionLinks(kernel, [{ parent: "root", child: "ghost", via: "tool_call" }])).toHaveLength(1);
});
