import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { createKapApprovalHandler } from "../../packages/oar/src/runtimes/kimi/kap-approvals.js";
import type { KapPendingInteraction } from "../../packages/oar/src/runtimes/kimi/kap-projection-state.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";

afterEach(() => { vi.restoreAllMocks(); });

const success = () => Response.json({ code: 0, data: { resolved: true } });

function fixture(policy?: "decline" | "host") {
  const kernel = createSessionKernel("kap");
  const pending = new Set<string>();
  const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => success());
  let closed = false;
  const exit = Promise.withResolvers<void>();
  const handler = createKapApprovalHandler(kernel, { origin: "http://127.0.0.1:1", token: "token" }, "kap", policy, pending, {
    isSocketClosed: () => closed,
    waitForExit: async () => { await exit.promise; },
  });
  const receive = (kind: KapPendingInteraction["kind"]) => {
    handler.receive({
      kind, interactionId: "permission", agentId: "child", native: { interaction_id: "permission", kind },
    }, { agentPath: ["child"] });
  };
  return {
    kernel, handler, pending, post, receive,
    closeSocket: () => { closed = true; },
    recordExit: () => { kernel.processExited(1); exit.resolve(); },
    answers: () => kernel.records().filter(record => record.kind === "response" && record.body.kind === "answered"),
  };
}

const modes = [
  { policy: undefined, kind: "approval", body: { kind: "approval", decision: "approved" } },
  { policy: "decline", kind: "approval", body: { kind: "approval", decision: "rejected" } },
  { policy: "host", kind: "question", body: { kind: "question", dismissed: true } },
] as const;

test.each(modes)("KAP $policy $kind never posts after synchronous disposal", async ({ policy, kind }) => {
  const f = fixture(policy);
  f.kernel.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp") { void f.kernel.dispose(() => {}); }
  });
  f.receive(kind);
  await nextTurn();
  expect(f.kernel.unreachable()?.code).toBe("disposed");
  expect(f.post).not.toHaveBeenCalled();
  expect(f.answers()).toEqual([]);
});

test.each(modes)("KAP $policy $kind still posts exactly once to a live interaction", async ({ policy, kind, body }) => {
  const f = fixture(policy);
  f.receive(kind);
  await nextTurn();
  expect(f.post).toHaveBeenCalledTimes(1);
  expect(f.post).toHaveBeenCalledWith("http://127.0.0.1:1/api/v1/sessions/kap/interactions/permission",
    expect.objectContaining({ method: "POST", body: JSON.stringify(body) }));
  expect(f.answers()).toMatchObject([{
    requestId: "permission", agentPath: ["child"], body: { kind: "answered", native: body },
  }]);
});

test("KAP skips automatic grants in the WebSocket close to process exit window", async () => {
  const f = fixture();
  f.kernel.rawEvents(record => {
    if (record.kind === "request" && record.direction === "toApp") { f.closeSocket(); }
  });
  f.receive("approval");
  await nextTurn();
  expect(f.kernel.unreachable()).toBeNull();
  expect(f.post).not.toHaveBeenCalled();
  f.recordExit();
  expect(f.answers()).toEqual([]);
});

function intercept(f: ReturnType<typeof fixture>, kind: KapPendingInteraction["kind"]) {
  const response = Promise.withResolvers<Response>();
  f.post.mockImplementationOnce(async () => response.promise);
  f.receive(kind);
  expect(f.post).toHaveBeenCalledTimes(1);
  return response;
}

test.each(["dispose", "close", "exit"])("KAP ignores an HTTP success after %s during the automatic POST", async stop => {
  const f = fixture();
  const response = intercept(f, "approval");
  if (stop === "close") { f.closeSocket(); }
  else if (stop === "dispose") { await f.kernel.dispose(() => {}); }
  else { f.recordExit(); }
  response.resolve(success());
  await nextTurn();
  expect(f.answers()).toEqual([]);
});

test("a late KAP question dismissal cannot clear a host approval that reused its id", async () => {
  const f = fixture("host");
  const response = intercept(f, "question");
  f.receive("approval");
  response.resolve(success());
  await nextTurn();
  expect(f.pending.has("permission")).toBe(true);
  expect(f.answers()).toEqual([]);
  expect(await f.handler.answer("permission", { kind: "reject" })).toMatchObject({ kind: "answered" });
  expect(f.pending.size).toBe(0);
});

test("KAP retains host exit attribution without posting to a closed socket", async () => {
  const f = fixture("host");
  f.receive("approval");
  f.closeSocket();
  const outcome = f.handler.answer("permission", { kind: "allow_once" });
  await nextTurn();
  expect(f.post).not.toHaveBeenCalled();
  f.recordExit();
  expect(await outcome).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  expect(f.pending.size).toBe(0);
  expect(f.answers()).toEqual([]);
});
