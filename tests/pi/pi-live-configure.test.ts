/* oxlint-disable eslint/max-statements -- The test stands in for both Pi transports. */
/* oxlint-disable typescript/consistent-type-assertions -- The fake session deliberately supplies only the SDK surface under test. */
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { PromptOptions } from "@earendil-works/pi-coding-agent";
import { piSession } from "../../packages/oar/src/runtimes/pi/session.js";

class FakePiSession {
  readonly sessionId = "pi-configure";
  readonly sessionFile = "/tmp/pi-configure.jsonl";
  readonly extensionRunner = { emit: async (): Promise<void> => {} };
  readonly modelRuntime = { getModel: (provider: string, id: string) => provider === "fixture" && ["x", "y"].includes(id) ? { provider, id, reasoning: true } : undefined };
  model: { provider: string; id: string; reasoning: boolean } | undefined = { provider: "fixture", id: "x", reasoning: true };
  thinkingLevel = "medium";
  isStreaming = false;
  activeTools: string[] = [];
  onSetModel: (() => void) | undefined;
  readonly setModelOptions: unknown[] = [];
  readonly setThinkingOptions: unknown[] = [];
  deferSetModel: Promise<void> | undefined;
  private readonly listeners: ((event: unknown) => void)[] = [];
  private finish: (() => void) | undefined;

  subscribe(listener: (event: unknown) => void): () => void { this.listeners.push(listener); return () => {}; }
  getContextUsage(): undefined { return undefined; }
  getActiveToolNames(): string[] { return [...this.activeTools]; }
  getAvailableThinkingLevels(): string[] { return ["off", "low", "medium", "high"]; }
  async prompt(_input: string, options?: PromptOptions): Promise<void> {
    options?.preflightResult?.("started"); this.isStreaming = true; this.emit({ type: "agent_start" });
    const wait = Promise.withResolvers<void>(); this.finish = wait.resolve; await wait.promise;
  }
  async setModel(model: { provider: string; id: string; reasoning: boolean }, options?: { persist?: boolean }): Promise<void> {
    this.setModelOptions.push(options);
    if (this.deferSetModel !== undefined) { await this.deferSetModel; }
    this.model = model; this.thinkingLevel = "off";
    this.onSetModel?.();
  }
  setThinkingLevel(level: string, options?: { persist?: boolean }): void { this.setThinkingOptions.push(options); this.thinkingLevel = level; this.emit({ type: "thinking_level_changed", level }); }
  end(): void { this.isStreaming = false; this.emit({ type: "agent_end", messages: [], willRetry: false }); this.emit({ type: "agent_settled", aborted: false }); this.finish?.(); this.finish = undefined; }
  async abort(): Promise<void> { this.end(); }
  async bindExtensions(): Promise<void> {}
  async compact(): Promise<void> {}
  dispose(): void {}
  emit(event: unknown): void { for (const listener of this.listeners) { listener(event); } }
}

const opened = vi.hoisted(() => ({ current: null as FakePiSession | null }));
vi.mock("../../packages/oar/src/runtimes/pi/open.js", async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openPiAgentSession: async () => { opened.current = new FakePiSession(); return opened.current; },
}));
afterEach(() => { opened.current = null; vi.restoreAllMocks(); });

async function open(): Promise<{ readonly session: Awaited<ReturnType<typeof piSession>>; readonly pi: FakePiSession }> {
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  assert.ok(opened.current);
  return { session, pi: opened.current };
}

test("Pi SDK configures model then effort from native readback without persisting defaults", async () => {
  const { session, pi } = await open();
  expect(await session.configure?.({ model: "fixture/y", effort: "high" })).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("fixture/y");
  expect(session.effort().value).toBe("high");
  expect(await session.configure?.({ model: "fixture/x" })).toMatchObject({ kind: "accepted" });
  expect(session.effort().value).toBe("high");
  expect(pi.setModelOptions).toEqual([{ persist: false }, { persist: false }]);
  expect(pi.setThinkingOptions).toEqual([{ persist: false }, { persist: false }]);
  const configure = session.records().find(record => record.kind === "request" && record.body.kind === "configure");
  const model = session.records().find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model" && event.model === "fixture/y"));
  const effort = session.records().find(record => record.kind === "frame" && record.body.events.some(event => event.kind === "effort" && event.effort === "high"));
  const response = session.records().find(record => record.kind === "response" && configure?.kind === "request" && record.requestId === configure.id);
  assert.ok(configure?.kind === "request" && model !== undefined && effort !== undefined && response !== undefined);
  assert.ok(configure.seq < model.seq && model.seq < effort.seq && effort.seq < response.seq);
  await session.dispose();
});

test("Pi SDK validates before busy gating and rolls back a model when effort is refused", async () => {
  const { session, pi } = await open();
  await session.prompt("hold");
  expect(await session.configure?.({})).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "busy" });
  pi.end(); await settle();
  expect(await session.configure?.({ model: "fixture/y", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(session.model().value).toBe("fixture/x");
  await session.dispose();
});

test("Pi SDK reports a silent native effort clamp on a model-only switch", async () => {
  const { session, pi } = await open();
  vi.spyOn(pi, "getAvailableThinkingLevels").mockReturnValue(["off"]);
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  expect(pi.setThinkingOptions).toHaveLength(0);
  expect(session.effort().value).toBe("off");
  await session.dispose();
});

test("Pi SDK uses the configuration supplied at call time throughout an asynchronous switch", async () => {
  const { session, pi } = await open();
  const selection = { model: "fixture/y", effort: "high" };
  const pending = session.configure?.(selection);
  selection.model = "fixture/x";
  selection.effort = "low";
  const result = await pending;
  expect(result?.kind).toBe("accepted");
  expect(pi.model?.id).toBe("y");
  expect(pi.thinkingLevel).toBe("high");
  expect(result?.request.body).toEqual({ kind: "configure", configuration: { model: "fixture/y", effort: "high" } });
  await session.dispose();
});

test("Pi SDK restores the actual selection when setModel fails after writing the model", async () => {
  const { session, pi } = await open();
  const setter = vi.spyOn(pi, "setModel").mockImplementationOnce(async model => {
    pi.model = model;
    pi.thinkingLevel = "off";
    throw new Error("fixture transcript write failed");
  });
  const result = await session.configure?.({ model: "fixture/y", effort: "high" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "fixture transcript write failed" });
  expect(setter).toHaveBeenCalledTimes(2);
  expect(pi.model?.id).toBe("x");
  expect(pi.thinkingLevel).toBe("medium");
  expect(session.model().value).toBe("fixture/x");
  expect(session.effort().value).toBe("medium");
  await session.dispose();
});

test("Pi SDK publishes residual native state before refusal when rollback also fails", async () => {
  const { session, pi } = await open();
  vi.spyOn(pi, "setModel").mockImplementationOnce(async model => {
    pi.model = model;
    pi.thinkingLevel = "off";
    throw new Error("original setter failure");
  }).mockRejectedValueOnce(new Error("rollback failure"));
  const result = await session.configure?.({ model: "fixture/y" });
  expect(result).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "original setter failure" });
  expect(session.model().value).toBe("fixture/y");
  expect(session.effort().value).toBe("off");
  expect(pi.setThinkingOptions).toHaveLength(0);
  assert.ok(result !== undefined);
  const frame = session.records().findLast(record => record.kind === "frame" && record.body.events.some(event => event.kind === "model"));
  assert.ok(frame !== undefined && result.request.seq < frame.seq && frame.seq < result.response.seq);
  await session.dispose();
});

test("Pi SDK reserves configure before synchronous observers and rejects disposed races", async () => {
  const { session } = await open();
  const observerPrompts: ReturnType<typeof session.prompt>[] = [];
  session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "configure" && observerPrompts.length === 0) {
      observerPrompts.push(session.prompt("overtake"));
    }
  });
  expect(await session.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "accepted" });
  expect(await observerPrompts[0]).toMatchObject({ kind: "rejected", code: "busy" });
  await session.dispose();

  const { session: disposedInObserver } = await open();
  disposedInObserver.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "configure") { void disposedInObserver.dispose(); }
  });
  expect(await disposedInObserver.configure?.({ model: "fixture/y" })).toMatchObject({ kind: "rejected", code: "disposed" });

  const { session: disposedMidFlight, pi } = await open();
  const gate = Promise.withResolvers<void>();
  pi.deferSetModel = gate.promise;
  const pending = disposedMidFlight.configure?.({ model: "fixture/y" });
  await expect.poll(() => pi.setModelOptions.length).toBe(1);
  const disposal = disposedMidFlight.dispose();
  gate.resolve();
  expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
  expect(pi.setThinkingOptions).toHaveLength(0);
  expect(pi.setModelOptions).toHaveLength(1);
  await disposal;
});

test("Pi SDK keeps configure busy across syncPiTools, survives tool-observer throws, and isolates observer mutations", async () => {
  const { session, pi } = await open();
  pi.onSetModel = () => { pi.activeTools = ["read"]; };

  const nested: { promise: ReturnType<NonNullable<typeof session.configure>> | undefined } = { promise: undefined };
  let mutatedRequestSeen = false;
  const unsub = session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "configure" && !mutatedRequestSeen) {
      mutatedRequestSeen = true;
      Object.assign(record.body.configuration, { model: "fixture/tampered" });
    }
    if (record.kind === "frame" && record.body.type === "pi/tools" && nested.promise === undefined) {
      nested.promise = session.configure?.({ effort: "low" });
      throw new Error("observer boom on pi/tools");
    }
  });
  const first = await session.configure?.({ model: "fixture/y" });
  unsub();

  expect(first).toMatchObject({ kind: "accepted" });
  expect(session.model().value).toBe("fixture/y");
  expect(session.tools().value).toEqual(["read"]);
  expect(nested.promise).toBeDefined();
  expect(await nested.promise).toMatchObject({ kind: "rejected", code: "busy" });
  // Even after the pi/tools observer threw, configuring was reset so a follow-up configure succeeds.
  expect(await session.configure?.({ effort: "low" })).toMatchObject({ kind: "accepted" });
  expect(session.effort().value).toBe("low");
  await session.dispose();
});
