/* oxlint-disable eslint/max-statements -- Each scenario exercises multi-step abort/retry/steer transitions. */
import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import { createAcpTurns } from "../../packages/oar/src/shared/acp/turns.js";
import { createUsageUpdateGate } from "../../packages/oar/src/shared/acp/profile.js";
import type { AcpProcess } from "../../packages/oar/src/shared/acp/process.js";
import { profile } from "../fixtures/acp-session-support.js";

function setup() {
  const kernel = createSessionKernel("root");
  const native = Promise.withResolvers<object>();
  const send = vi.fn(async () => native.promise);
  const notify = vi.fn(async () => {});
  const kill = vi.fn();
  const transport = { spawned: Promise.resolve(), closed: false, exitCode: null, kill, connection: { agent: { request: send, notify } } };
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Controlled transport stub for ACP turn state machine tests.
  const runtime = transport as unknown as AcpProcess;
  const turns = createAcpTurns({
    kernel,
    runtime,
    profile: profile({ steerSupersedesPrompt: true }),
    usageGate: createUsageUpdateGate(),
    capabilities: { images: false },
    promptUsage: () => null,
  });
  const ends = () => kernel.records().flatMap(record => (record.kind === "frame" ? record.body.events.filter(event => event.kind === "turn_ended") : []));
  return { kernel, native, send, notify, kill, turns, ends };
}

test("failed session/cancel resets abortRequested so retry, steer, and failure outcome remain accurate", async () => {
  const { kernel, native, send, notify, turns, ends } = setup();
  await kernel.control({ kind: "prompt", input: "A" }, request => turns.begin(request, "A"));
  await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(1); });
  const state = turns.active();
  assert.ok(state);

  notify.mockRejectedValueOnce(new Error("cancel write failed"));
  const firstAbort = await turns.abort(state);
  expect(firstAbort).toEqual({ kind: "rejected", code: "error", reason: "cancel write failed" });
  expect(state.abortRequested).toBe(false);

  // Subsequent steer must not be rejected with no_active_turn.
  expect(await turns.steer(state, "B", undefined, {})).toEqual({ kind: "accepted" });
  await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(2); });

  // Retrying abort must send session/cancel again instead of short-circuiting.
  notify.mockRejectedValueOnce(new Error("still broken"));
  expect(await turns.abort(state)).toEqual({ kind: "rejected", code: "error", reason: "still broken" });
  expect(notify).toHaveBeenCalledTimes(2);
  expect(state.abortRequested).toBe(false);

  // A subsequent prompt failure must classify as failed, not aborted.
  native.reject(new Error("model crashed"));
  await vi.waitFor(() => { expect(ends()).toHaveLength(1); });
  expect(ends()[0]).toMatchObject({ kind: "turn_ended", outcome: { kind: "failed" } });
});

test("concurrent abort during failing session/cancel shares the rejection instead of returning accepted", async () => {
  const { kernel, native, send, notify, turns, ends } = setup();
  await kernel.control({ kind: "prompt", input: "A" }, request => turns.begin(request, "A"));
  await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(1); });
  const state = turns.active();
  assert.ok(state);

  const cancelGate = Promise.withResolvers<void>();
  notify.mockImplementationOnce(async () => cancelGate.promise);

  const first = turns.abort(state);
  const second = turns.abort(state);
  cancelGate.reject(new Error("cancel pipe closed"));

  const [r1, r2] = await Promise.all([first, second]);
  expect(r1).toEqual({ kind: "rejected", code: "error", reason: "cancel pipe closed" });
  expect(r2).toEqual({ kind: "rejected", code: "error", reason: "cancel pipe closed" });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(state.abortRequested).toBe(false);

  // Retry succeeds now that the in-flight failure cleaned up.
  expect(await turns.abort(state)).toEqual({ kind: "accepted" });
  expect(notify).toHaveBeenCalledTimes(2);
  native.resolve({ stopReason: "cancelled" });
  await vi.waitFor(() => { expect(ends()).toHaveLength(1); });
});

test("abort does not arm fallback timer if turn already closed while session/cancel was in flight", async () => {
  const { kernel, native, send, notify, turns, ends } = setup();
  await kernel.control({ kind: "prompt", input: "A" }, request => turns.begin(request, "A"));
  await vi.waitFor(() => { expect(send).toHaveBeenCalledTimes(1); });
  const state = turns.active();
  assert.ok(state);

  const cancelGate = Promise.withResolvers<void>();
  notify.mockImplementationOnce(async () => cancelGate.promise);

  const aborting = turns.abort(state);
  native.resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => { expect(ends()).toHaveLength(1); });
  cancelGate.resolve();

  expect(await aborting).toEqual({ kind: "accepted" });
  expect(state.fallback).toBeNull();
});
