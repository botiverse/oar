/* oxlint-disable max-statements -- One kernel and one view cover root scope, copying and bounded retention. */
import assert from "node:assert/strict";
import { expect, test } from "vitest";
import type { AdapterSession, ControlResult, Frame, RawEvent } from "../packages/oar/src/index.js";
import { initialSessionView, reduceSessionView, toolsOf } from "../packages/oar/src/observe/index.js";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";

function sessionOver(kernel: SessionKernel): AdapterSession {
  const control = async (body: ControlResult["request"]["body"]): Promise<ControlResult> =>
    kernel.control(body, () => ({ kind: "accepted" }));
  return {
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, attribution: "nested", images: false },
    prompt: async (input) => control({ kind: "prompt", input }),
    queue: async (input) => control({ kind: "queue", input }),
    abort: async () => control({ kind: "abort" }),
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    dispose: async () => {},
  };
}

function frame(seq: number, events: Frame["body"]["events"], scope: { sessionId?: string; agentPath?: readonly string[] } = {}): Frame {
  return { kind: "frame", seq, sessionId: scope.sessionId ?? "root", agentPath: scope.agentPath ?? [], receivedAt: seq,
    body: { type: "native", native: {}, events } };
}

test("tools fold only the root agent and copy lists on write and read across Session, toolsOf and SessionView", () => {
  const kernel = createSessionKernel("root");
  const session = sealSession(sessionOver(kernel));
  assert.deepEqual(session.tools(), { value: null, seq: -1 });
  const reported = ["Bash", "Read"];
  kernel.frame({ type: "system/init", native: {}, events: [{ kind: "tools", tools: reported }] });
  assert.deepEqual(session.tools(), { value: ["Bash", "Read"], seq: 0 });
  const first = session.tools().value;
  assert.ok(first !== null);
  Reflect.set(first, 0, "Mutated");
  assert.deepEqual(session.tools().value, ["Bash", "Read"]);
  assert.deepEqual(toolsOf(session.records(), "root").value, ["Bash", "Read"]);
  reported.push("Later");
  assert.deepEqual(session.tools().value, ["Bash", "Read"]);
  kernel.frame({ type: "system/init", native: {}, events: [{ kind: "tools", tools: ["ChildOnly"] }] }, { agentPath: ["child"] });
  kernel.frame({ type: "system/init", native: {}, events: [{ kind: "tools", tools: ["Other"] }] }, { sessionId: "child" });
  assert.deepEqual(session.tools(), { value: ["Bash", "Read"], seq: 1 });
  kernel.frame({ type: "system/init", native: {}, events: [{ kind: "tools", tools: [] }] });
  assert.deepEqual(session.tools(), { value: [], seq: 3 });

  const viewNames = ["Bash", "Read"];
  const records: Frame[] = [
    frame(0, [{ kind: "tools", tools: viewNames }]),
    frame(1, [{ kind: "tools", tools: ["ChildOnly"] }], { agentPath: ["child"] }),
    frame(2, [{ kind: "tools", tools: ["Other"] }], { sessionId: "child" }),
  ];
  expect(initialSessionView().tools).toBeNull();
  const view = viewOf(records, "stream", "root");
  expect(view.tools).toEqual(["Bash", "Read"]);
  const offline = toolsOf(records, "root").value;
  assert.ok(offline !== null);
  expect(offline).toEqual(["Bash", "Read"]);
  Reflect.set(offline, 0, "Mutated");
  expect(toolsOf(records, "root").value).toEqual(["Bash", "Read"]);
  expect(records.reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView("root"))).toEqual(view);
  viewNames.push("Later");
  expect(view.tools).toEqual(["Bash", "Read"]);
});

test("a small retainedRecords window keeps tools() equal to the full-stream folds after eviction", () => {
  const kernel = createSessionKernel("root", undefined, undefined, 4);
  const session = sealSession(sessionOver(kernel));
  const archive: RawEvent[] = [];
  session.rawEvents(record => { archive.push(structuredClone(record)); });
  kernel.frame({ type: "system/init", native: {}, events: [{ kind: "tools", tools: ["Bash", "Read"] }] });
  for (let index = 0; index < 4; index += 1) { kernel.frame({ type: "later", native: { index }, events: [] }); }
  assert.equal(session.records().some(record => record.kind === "frame" && record.body.events.some(event => event.kind === "tools")), false);
  assert.deepEqual(session.tools(), { value: ["Bash", "Read"], seq: 4 });
  assert.deepEqual(toolsOf(archive, "root").value, session.tools().value);
  assert.deepEqual(viewOf(archive, "stream", "root").tools, session.tools().value);
});

test("unseeded SessionView clears provisional child tools when rootSessionId corrects to the true root", () => {
  const records: Frame[] = [
    frame(0, [{ kind: "model", model: "child-model" }, { kind: "tools", tools: ["ChildSecretTool"] }], { sessionId: "child" }),
    frame(1, [{ kind: "session_linked", parent: "root", child: "child", via: "tool_call" }], { sessionId: "root" }),
  ];
  const incremental = records.reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  const batch = viewOf(records, "stream");
  expect(incremental.rootSessionId).toBe("root");
  expect(incremental.model).toBeNull();
  expect(incremental.tools).toBeNull();
  expect(incremental.tools).toEqual(batch.tools);
});
