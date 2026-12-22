/* oxlint-disable eslint/max-statements -- End-to-end control assertions keep the stream ordering evidence together. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { kimiAcpProfile } from "../../packages/oar/src/runtimes/kimi/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-acp-agent.mjs", import.meta.url));
const installation = { kind: "available", via: "executable", command: process.execPath } as const;

async function startKimi(mode = "kimi-live", env?: Record<string, string>, extra?: Partial<SessionOptions>): Promise<Session> {
  return acpSession({ ...kimiAcpProfile, args: [fixture, mode] })(installation, { cwd: process.cwd(), ...(env === undefined ? {} : { env }), ...extra });
}

test("Kimi ACP exposes live configure from model readback and orders updates before response", async () => {
  const session = await startKimi();
  assert.equal(typeof session.configure, "function");
  const result = await session.configure?.({ model: "requested-y", effort: "high" });
  expect(result).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  expect(session.effort().value).toBe("high");
  const records = session.records();
  const configure = records.find(record => record.kind === "request" && record.body.kind === "configure");
  const modelUpdate = records.find(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "model" && event.model === "requested-y"));
  const effortUpdate = records.find(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "effort" && event.effort === "high"));
  const response = records.find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  assert.ok(configure?.kind === "request");
  assert.ok(modelUpdate !== undefined);
  assert.ok(effortUpdate !== undefined);
  assert.ok(response !== undefined);
  assert.ok(configure.seq < modelUpdate.seq);
  assert.ok(modelUpdate.seq < effortUpdate.seq);
  assert.ok(effortUpdate.seq < response.seq);
  await session.dispose();
});

test("Kimi ACP refuses configure while a turn or held input is pending", async () => {
  const active = await startKimi();
  await active.prompt("hold");
  expect(await active.configure?.({ model: "requested-y" })).toMatchObject({ kind: "rejected", code: "busy" });
  await active.dispose();

  const queued = await startKimi();
  await queued.queue("later");
  expect(await queued.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
  await queued.dispose();
});

test("Kimi ACP keeps model configure available when the open response has no effort selector", async () => {
  const session = await startKimi("no-thought-level");
  expect(typeof session.configure).toBe("function");
  expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("requested-y");
  expect(await session.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  await session.dispose();
});

test("Kimi ACP turns a native configuration refusal into runtime_refused", async () => {
  const session = await startKimi();
  const result = await session.configure?.({ effort: "bogus" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  await session.dispose();
});

test("Kimi ACP rolls back a model when a combined effort change is refused", async () => {
  const session = await startKimi();
  const result = await session.configure?.({ model: "requested-y", effort: "bogus" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("fixture-model-x");
  expect(session.effort().value).toBe("medium");
  const modelUpdates = session.records().filter(record => record.kind === "frame" && record.body.type === "config_option_update" && record.body.events.some(event => event.kind === "model"));
  expect(modelUpdates).toHaveLength(3);
  await session.dispose();
});

test("Kimi ACP validates configure before busy gating", async () => {
  const session = await startKimi();
  await session.prompt("hold");
  expect(await session.configure?.({})).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await session.configure?.({ effort: null })).toMatchObject({ kind: "rejected", code: "unsupported" });
  await session.dispose();
});

test("Kimi ACP maps process exit while configure is awaiting readback", async () => {
  const session = await startKimi("kimi-live", { FAKE_ACP_OMIT_KIMI_PUSH: "1", FAKE_ACP_CONFIG_EXIT_AFTER_REPLY: "1" });
  const result = await session.configure?.({ model: "requested-y" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("Kimi ACP maps dispose while configure is awaiting readback", async () => {
  const session = await startKimi("kimi-live", { FAKE_ACP_OMIT_KIMI_PUSH: "1" });
  const pending = session.configure?.({ model: "requested-y" });
  await expect.poll(() => session.records().some(record => record.kind === "request" && record.body.kind === "configure")).toBe(true);
  await session.dispose();
  expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
});

test("Kimi ACP holds adapter-queued input while configure is in flight and drains it after settlement", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-kimi-configure-gate-"));
  const releaseFile = path.join(dir, "release");
  const session = await startKimi("kimi-live", { FAKE_ACP_RELEASE_PUSH_FILE: releaseFile });
  try {
    const observerInputId = "00000000-0000-4000-8000-000000000012";
    session.rawEvents((record) => {
      if (record.kind === "frame" && record.body.type === "config_option_update") {
        void session.queue("from push observer", { inputId: observerInputId });
      }
    });
    const pending = session.configure?.({ model: "requested-y" });
    await expect.poll(() => session.records().some(record => record.kind === "request" && record.body.kind === "configure")).toBe(true);
    expect(await session.prompt("blocked")).toMatchObject({ kind: "rejected", code: "busy" });
    expect(await session.configure?.({ effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
    const inputId = "00000000-0000-4000-8000-000000000011";
    const queued = await session.queue("after configure", { inputId });
    expect(queued).toMatchObject({ kind: "accepted", response: { body: { kind: "accepted", queued: "adapter" } } });
    expect(session.records().some(record => record.kind === "request" && record.body.kind === "prompt" && record.body.carries?.includes(inputId) === true)).toBe(false);
    await writeFile(releaseFile, "go");
    const settled = await pending;
    expect(settled).toMatchObject({ kind: "accepted" });
    await expect.poll(() => session.records().filter(record => record.kind === "frame" && record.body.events.some(event => event.kind === "turn_ended"))).toHaveLength(2);
    const drained = session.records().find(record => record.kind === "request" && record.body.kind === "prompt" && record.body.carries?.includes(inputId) === true);
    const observerDrained = session.records().find(record => record.kind === "request" && record.body.kind === "prompt" && record.body.carries?.includes(observerInputId) === true);
    assert.ok(settled !== undefined && drained !== undefined && observerDrained !== undefined);
    assert.ok(settled.response.seq < drained.seq);
    assert.ok(drained.seq < observerDrained.seq);
  } finally {
    await session.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Kimi ACP retains latest configOptions across retainedBytes elision and retainedRecords eviction", async () => {
  const session = await startKimi("kimi-live", undefined, { retainedBytes: 1, retainedRecords: 1 });
  expect(await session.configure?.({ model: "requested-y", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(await session.prompt("hello")).toMatchObject({ kind: "accepted" });
  await expect.poll(() => session.status().value.kind).toBe("idle");
  expect(session.records()).toHaveLength(1);
  // Rolling back a failed combined update reads the prior model ("requested-y") from currentConfig(),
  // even though opened.response had "fixture-model-x" and all earlier frames were elided and evicted.
  expect(await session.configure?.({ model: "fixture-model-x", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("requested-y");
  expect(session.effort().value).toBe("high");
  await session.dispose();
});

test("ACP configure rejects busy while abort cancellation observation outlives a completed turn", async () => {
  const acpProcesses = await import("../../packages/oar/src/shared/acp/process.js");
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<{ readonly commit: () => void; readonly complete: () => void }>();
  const nativeStart = acpProcesses.startAcpProcess;
  const spy = vi.spyOn(acpProcesses, "startAcpProcess").mockImplementation((...args) => {
    const runtime = nativeStart(...args);
    return {
      ...runtime,
      observeCancellation: async () => {
        entered.resolve();
        const observation = await gate.promise;
        return observation;
      },
    };
  });
  let session: Session | undefined = undefined;
  try {
    session = await startKimi("kimi-live");
    const abortPromises: ReturnType<Session["abort"]>[] = [];
    let promptRequestId = "";
    session.rawEvents((record) => {
      if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "prompt") {
        promptRequestId = record.id;
      } else if (record.kind === "response" && record.requestId === promptRequestId && record.body.kind === "accepted" && session !== undefined) {
        // Start abort synchronously on prompt acceptance, before any stdout reply can close the turn.
        abortPromises.push(session.abort());
      }
    });
    expect(await session.prompt("hello")).toMatchObject({ kind: "accepted" });
    await entered.promise;
    // Wait until the turn closes so turns.active() is null while pendingCancellation() is still unresolved.
    await expect.poll(() => session?.status().value.kind).toBe("idle");
    expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "rejected", code: "busy" });
    gate.resolve({ commit: () => {}, complete: () => {} });
    expect(await abortPromises[0]).toMatchObject({ kind: "rejected", code: "no_active_turn" });
    expect(await session.configure?.({ model: "requested-y" })).toMatchObject({ kind: "accepted" });
    expect(session.model().value).toBe("requested-y");
  } finally {
    gate.resolve({ commit: () => {}, complete: () => {} });
    await session?.dispose();
    spy.mockRestore();
  }
});

test("ACP configure rejects as disposed when dispose fires inside the config_option_update observer", async () => {
  const session = await startKimi("kimi-live");
  const disposals: Promise<void>[] = [];
  session.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "config_option_update" && disposals.length === 0) {
      disposals.push(session.dispose());
    }
  });
  const settled = await session.configure?.({ model: "requested-y" });
  await Promise.all(disposals);
  expect(settled?.kind).toBe("rejected");
  expect(["disposed", "runtime_exited"]).toContain(settled?.kind === "rejected" ? settled.code : undefined);
});

