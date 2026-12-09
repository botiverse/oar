import { expect, test, vi } from "vitest";
import type { AppServerClient } from "../packages/oar/src/runtimes/codex/app-server-client.js";
import { rpcControl } from "../packages/oar/src/runtimes/codex/rpc-control.js";
import type { MspClient } from "../packages/oar/src/runtimes/muse/msp-client.js";
import { mspRpcControl } from "../packages/oar/src/runtimes/muse/rpc-control.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import heldQueueSession from "./fixtures/held-queue-session.js";

test.each(["dispose", "exit"] as const)("SessionKernel.control skips decide when a request observer triggers %s", async (action) => {
  const kernel = createSessionKernel("kernel-observer");
  const decide = vi.fn(() => ({ kind: "accepted" as const }));
  kernel.rawEvents((record) => {
    if (record.kind !== "request" || record.body.kind !== "prompt") { return; }
    if (action === "dispose") { void kernel.dispose(() => {}); }
    else { kernel.processExited(1, "observer exit"); }
  });
  const result = await kernel.control({ kind: "prompt", input: "never decide" }, decide);
  expect([decide.mock.calls.length, result.response.body]).toEqual([0, expect.objectContaining({ kind: "rejected", code: action === "dispose" ? "disposed" : "runtime_exited" })]);
});

test("codex rpcControl does not gate or send when a request observer disposes the session", async () => {
  const kernel = createSessionKernel("codex-observer-dispose");
  const request = vi.fn<AppServerClient["request"]>();
  const gate = vi.fn(() => null);
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "prompt") { void kernel.dispose(() => {}); }
  });
  const result = await rpcControl(kernel, { request }, {
    body: { kind: "prompt", input: "never send" },
    gate,
    method: "turn/start",
    params: () => ({}),
    onReply: () => ({ kind: "accepted" }),
    onError: (reason) => ({ kind: "rejected", code: "runtime_refused", reason }),
  });
  expect([gate.mock.calls.length, request.mock.calls.length, result.response.body]).toEqual([0, 0, expect.objectContaining({ kind: "rejected", code: "disposed" })]);
});

test("codex rpcControl does not send when session becomes unreachable during plan.prepare", async () => {
  const kernel = createSessionKernel("codex-prepare-dispose");
  const request = vi.fn<AppServerClient["request"]>();
  const result = await rpcControl(kernel, { request }, {
    body: { kind: "abort" },
    gate: () => null,
    prepare: async () => { await kernel.dispose(() => {}); return null; },
    method: "turn/interrupt",
    params: () => ({}),
    onReply: () => ({ kind: "accepted" }),
    onError: (reason) => ({ kind: "rejected", code: "runtime_refused", reason }),
  });
  expect([request.mock.calls.length, result.response.body]).toEqual([0, expect.objectContaining({ kind: "rejected", code: "disposed" })]);
});

test("muse mspRpcControl rejects invalid carries before publishing and blocks post-dispose RPCs", async () => {
  const kernel = createSessionKernel("muse-observer-dispose");
  const request = vi.fn<MspClient["request"]>();
  const gate = vi.fn(() => null);
  const badCarry = await mspRpcControl(kernel, { request }, {
    body: { kind: "prompt", input: "bad carry", carries: ["missing-input-id"] },
    gate,
    method: "turn/start",
    params: () => ({}),
    onReply: () => ({ kind: "accepted" }),
    onError: (reason) => ({ kind: "rejected", code: "runtime_refused", reason }),
  });
  kernel.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "prompt" && record.body.input === "never send") { void kernel.dispose(() => {}); }
  });
  const disposed = await mspRpcControl(kernel, { request }, {
    body: { kind: "prompt", input: "never send" },
    gate,
    method: "turn/start",
    params: () => ({}),
    onReply: () => ({ kind: "accepted" }),
    onError: (reason) => ({ kind: "rejected", code: "runtime_refused", reason }),
  });
  expect([gate.mock.calls.length, request.mock.calls.length, badCarry.response.body, disposed.response.body]).toEqual([
    0, 0,
    expect.objectContaining({ kind: "rejected", code: "unsupported" }),
    expect.objectContaining({ kind: "rejected", code: "disposed" }),
  ]);
});

test("stream-json abort skips cancellation observation when a request observer disposes the session", async () => {
  const f = await heldQueueSession("claude");
  try {
    await f.session.prompt("running");
    const observe = f.child === undefined ? undefined : vi.spyOn(f.child, "observeCancellation");
    let disposed: Promise<void> = Promise.resolve();
    f.session.rawEvents((record) => { if (record.kind === "request" && record.body.kind === "abort") { disposed = f.session.dispose(); } });
    const [aborted] = await Promise.all([f.session.abort(), disposed]);
    expect([aborted.response.body, observe?.mock.calls.length]).toEqual([expect.objectContaining({ kind: "rejected", code: "runtime_exited" }), 0]);
  } finally { vi.restoreAllMocks(); await f.session.dispose(); }
});
