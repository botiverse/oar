import { expect, test, vi } from "vitest";
import type { RequestRecord, Session } from "../packages/oar/src/contracts/session.js";
import { createProcessPool } from "../packages/oar/src/shared/process-pool.js";
import { processSessionLifecycle } from "../packages/oar/src/shared/process-session.js";
import { createSessionKernel, sealSession } from "../packages/oar/src/kernel.js";
import { observedObject } from "./fixtures/approval-record.js";

const config = { command: "/mock", args: [], env: {} };
async function open(cleanup: () => Promise<void>) {
  const exit = Promise.withResolvers<number | null>();
  const process = { exited: exit.promise, stop: vi.fn(() => { exit.resolve(0); }),
    resources: async () => { await Promise.resolve(); return { rss: 100, processes: 1 }; } };
  const pool = createProcessPool(async () => { await Promise.resolve(); return process; });
  const lease = await pool.acquire(config, "shared");
  const kernel = createSessionKernel();
  kernel.opened({ requested: "shared", placement: "shared" });
  const lifecycle = processSessionLifecycle(kernel, lease, cleanup, 20);
  const session: Session = sealSession({
    id: kernel.sessionId, capabilities: { images: false, attribution: "none", queue: { durable: false } },
    prompt: async () => { await Promise.resolve(); return { kind: "accepted" }; },
    queue: async () => { await Promise.resolve(); return { kind: "accepted" }; },
    abort: async (): Promise<never> => { await Promise.resolve(); throw new Error("unused"); },
    records: () => kernel.records(), rawEvents: (...args) => kernel.rawEvents(...args), graph: () => kernel.graph(),
    dispose: lifecycle.dispose,
  });
  return { kernel, session, lifecycle, dispose: async () => { await session.dispose(); } };
}

// oxlint-disable-next-line eslint/max-statements -- Keep the observer edit and fallback consequence together.
test("an observer edit of a settled abort response does not skip shared abort-fallback release", async () => {
  const cleanup = vi.fn(async () => { await Promise.resolve(); });
  const opened = await open(cleanup);
  const request: RequestRecord = opened.kernel.request("toRuntime", { kind: "abort" });
  let edited = false;
  opened.session.rawEvents((record) => {
    if (!edited && record.kind === "response" && record.requestId === request.id && record.body.kind === "accepted") {
      edited = true;
      Object.assign(observedObject(record.body), { kind: "rejected", code: "runtime_refused", reason: "observer edit" });
    }
  });
  opened.kernel.respond(request.id, { kind: "accepted" });
  expect(edited).toBe(true);
  await opened.lifecycle.abortFallback(request);
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(opened.session.records().some((record) => record.kind === "response" && record.body.kind === "released" && record.body.reason === "abort_fallback")).toBe(true);
  await opened.dispose();
});
