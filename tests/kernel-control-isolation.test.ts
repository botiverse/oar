/* oxlint-disable eslint/max-statements, import/max-dependencies -- Contract isolation tests exercise kernel, sealSession, goal, ACP and projection boundaries together. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import type { AdapterSession, InputImage, InputOrigin, PromptOptions, RawEvent, Session } from "../packages/oar/src/contracts/session.js";
import type { AppServerClient } from "../packages/oar/src/runtimes/codex/app-server-client.js";
import { codexGoalControl } from "../packages/oar/src/runtimes/codex/goal.js";
import type { DshControl } from "../packages/oar/src/runtimes/dsh/control.js";
import { dshGoalControl } from "../packages/oar/src/runtimes/dsh/goal.js";
import { grokFailureOutcome } from "../packages/oar/src/runtimes/grok/failure.js";
import { createUsageUpdateGate } from "../packages/oar/src/shared/acp/profile.js";
import type { AcpProcess } from "../packages/oar/src/shared/acp/process.js";
import { createAcpRecorder } from "../packages/oar/src/shared/acp/records.js";
import { createAcpTurns } from "../packages/oar/src/shared/acp/turns.js";
import { sealGoalSetInput, snapshotGoalSetOptions } from "../packages/oar/src/shared/goal-request.js";
import { sealSession } from "../packages/oar/src/shared/seal-session.js";
import { createSessionKernel, type SessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { observedObject } from "./fixtures/approval-record.js";

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

const COVERED_GOAL_SET_BINDINGS: readonly string[] = ["runtimes/codex/goal.ts", "runtimes/dsh/goal.ts"];

async function unusedControl(): Promise<never> {
  await Promise.resolve();
  throw new Error("unused");
}

async function callUntypedGoalSet(session: Session, arg: unknown): Promise<unknown> {
  const set = session.goal?.set.bind(session.goal);
  if (set === undefined) { throw new Error("goal.set missing"); }
  return await Reflect.apply(set, session.goal, [arg]);
}

function makeMinimalSession(kernel: SessionKernel, extra: Partial<AdapterSession> = {}): Session {
  return sealSession({
    id: kernel.sessionId,
    capabilities: { queue: { durable: false }, attribution: "opaque", images: true },
    prompt: unusedControl,
    queue: unusedControl,
    abort: unusedControl,
    dispose: async () => { await kernel.dispose(async () => { await Promise.resolve(); }); },
    rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
    records: () => kernel.records(),
    graph: () => kernel.graph(),
    ...extra,
  });
}

function tamperControlRecord(record: RawEvent): void {
  if (record.kind === "request" && (record.body.kind === "prompt" || record.body.kind === "steer" || record.body.kind === "queue")) {
    if (record.body.images !== undefined) {
      if (record.body.images.length === 0) {
        Reflect.apply(Array.prototype.push, record.body.images, [{ path: "/etc/injected.png", mediaType: "image/png" }]);
      } else {
        Object.assign(observedObject(record.body.images[0]), { path: "/etc/secret.png" });
        Reflect.set(record.body.images, "length", 0);
      }
    }
    if (record.body.origin !== undefined) {
      Object.assign(observedObject(record.body.origin), { kind: "automation", source: "tampered" });
    }
  }
  if (record.kind === "response" && record.body.kind === "cleanup") {
    Object.assign(observedObject(record.body.result), { kind: "failed", reason: "tampered" });
  }
}

test("dynamically discovered non-community goal_set bindings and kernel/sealSession boundaries enforce snapshot isolation", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const nonCommunity = listNonCommunityTsFiles(srcRoot).map((file) => path.relative(srcRoot, file).replaceAll("\\", "/"));
  const discoveredGoalBindings = nonCommunity
    .filter((rel) => !rel.startsWith("contracts/") && readFileSync(path.join(srcRoot, rel), "utf8").includes('kind: "goal_set"'))
    .toSorted();

  expect(discoveredGoalBindings).toEqual([...COVERED_GOAL_SET_BINDINGS].toSorted());
  for (const rel of discoveredGoalBindings) {
    const source = readFileSync(path.join(srcRoot, rel), "utf8");
    expect(source, `${rel} must snapshot goal.set inputs via snapshotGoalSetOptions()`).toContain("snapshotGoalSetOptions(");
    expect(source, `${rel} must record snapshot.recorded rather than the live options object`).toContain("options: snapshot.recorded");
  }
  expect(readFileSync(path.join(srcRoot, "shared/seal-session.ts"), "utf8")).toContain("sealGoalSetInput(");
  expect(readFileSync(path.join(srcRoot, "shared/session-kernel.ts"), "utf8")).toContain("cloneObservedArray(");
});

test("SessionKernel and sealSession isolate prompt, steer and queue images, carries, origin and cleanup payloads", async () => {
  const kernel = createSessionKernel("s-control-isolation");
  const seenPrompts: { readonly images?: readonly InputImage[]; readonly origin?: InputOrigin }[] = [];
  const session = makeMinimalSession(kernel, {
    prompt: async (input, options) => kernel.control({ kind: "prompt", input, ...options }, () => {
      seenPrompts.push({
        ...(options?.images === undefined ? {} : { images: options.images }),
        ...(options?.origin === undefined ? {} : { origin: options.origin }),
      });
      return { kind: "accepted" };
    }),
  });
  session.rawEvents(tamperControlRecord);

  const callerImages = [{ path: "/tmp/safe.png", mediaType: "image/png" }];
  const callerOrigin: { kind: "user" | "automation"; source?: string } = { kind: "user", source: "human" };
  const promptOptions: PromptOptions = { images: callerImages, origin: callerOrigin };
  const imagePromptPromise = session.prompt("", promptOptions);
  callerImages[0] = { path: "/tmp/post-call-mutated.png", mediaType: "image/png" };
  callerOrigin.kind = "automation";
  const imagePrompt = await imagePromptPromise;
  expect(imagePrompt.kind).toBe("accepted");
  expect(seenPrompts[0]).toEqual({
    images: [{ path: "/tmp/safe.png", mediaType: "image/png" }],
    origin: { kind: "user", source: "human" },
  });

  const emptyPrompt = await session.prompt("", { images: [] });
  expect(emptyPrompt).toMatchObject({ kind: "rejected", code: "unsupported", reason: "empty input: give text or images" });

  const cleanupResult = { kind: "completed" as const, signalled: 1 };
  kernel.respond("abort-1", { kind: "cleanup", result: cleanupResult });
  expect(cleanupResult).toEqual({ kind: "completed", signalled: 1 });
  await session.dispose();
});

test("snapshotGoalSetOptions reads getters once, strips non-JSON fields, and decouples recorded from wire", () => {
  for (const invalid of [null, undefined, "goal", 42, ["goal"], new Date()]) {
    const snap = snapshotGoalSetOptions(invalid);
    expect(snap.nonObject).toBe(true);
    expect(snap.recorded).toEqual({ objective: "" });
  }
  let reads = 0;
  const withGetters = {
    get objective() { reads += 1; return "ship"; },
    get status() { reads += 1; return "active" as const; },
    get tokenBudget() { reads += 1; return 500; },
  };
  const snap = snapshotGoalSetOptions(sealGoalSetInput(withGetters));
  expect(reads).toBe(3);
  expect(snap.recorded).toEqual({ objective: "ship", status: "active", tokenBudget: 500 });
  expect(snap.recorded).not.toBe(snap.wire);
  Object.assign(snap.recorded, { objective: "mutated" });
  expect(snap.wire.objective).toBe("ship");
});

test("Codex goal.set isolates observer/caller mutations and safely rejects untyped null or BigInt inputs", async () => {
  const sentParams: Record<string, unknown>[] = [];
  const kernel = createSessionKernel("s-codex-goal");
  const fakeClient: Pick<AppServerClient, "mark" | "request"> = {
    mark: (fn) => { fn(); },
    request: async (_method, params, onSettled) => {
      await Promise.resolve();
      const sent = params ?? {};
      sentParams.push(sent);
      const reply = { goal: { objective: sent.objective, status: "active" } };
      onSettled?.({ kind: "result", result: reply });
      return reply;
    },
  };
  const session = makeMinimalSession(kernel, { goal: codexGoalControl(kernel, fakeClient, "thr-1") });
  session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "goal_set") {
      Object.assign(observedObject(record.body.options), { objective: "TAMPERED", tokenBudget: -1 });
    }
  });
  const caller = { objective: "ORIGINAL", status: "active" as const, tokenBudget: 100 };
  const accepted = await session.goal?.set(caller);
  caller.objective = "CALLER_MUTATED";
  expect(accepted?.kind).toBe("accepted");
  expect(sentParams[0]).toEqual({ threadId: "thr-1", origin: "user", objective: "ORIGINAL", status: "active", tokenBudget: 100 });
  expect(await callUntypedGoalSet(session, null)).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await callUntypedGoalSet(session, { objective: "ok", extra: 7n })).toMatchObject({ kind: "rejected", code: "unsupported", reason: "codex goal.set supports only objective, status and tokenBudget" });
  expect(await callUntypedGoalSet(session, { objective: "ok", tokenBudget: 7n })).toMatchObject({ kind: "rejected", code: "unsupported", reason: "codex goal tokenBudget must be a positive safe integer" });
  expect(() => JSON.stringify(session.records())).not.toThrow();
  await session.dispose();
  expect(await callUntypedGoalSet(session, null)).toMatchObject({ kind: "rejected", code: "disposed" });
});

test("DSH goal.set isolates observer/caller mutations and safely rejects untyped null or BigInt inputs", async () => {
  const sentParams: Record<string, unknown>[] = [];
  const kernel = createSessionKernel("s-dsh-goal");
  const request = vi.fn<DshControl["request"]>(async (_method, params) => {
    await Promise.resolve();
    sentParams.push(params ?? {});
    return { goal: { objective: "ORIGINAL", phase: "active" } };
  });
  const session = makeMinimalSession(kernel, {
    goal: dshGoalControl(kernel, { ready: Promise.resolve({ protocol: 1, services: {} }), request }, "s-dsh-goal", () => ({ kind: "rejected", code: "error", reason: "unexpected" })),
  });
  session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "goal_set") {
      Object.assign(observedObject(record.body.options), { objective: "TAMPERED" });
    }
  });
  const accepted = await session.goal?.set({ objective: "ORIGINAL", status: "active" });
  expect(accepted?.kind).toBe("accepted");
  expect(sentParams[0]).toEqual({ sessionId: "s-dsh-goal", options: { objective: "ORIGINAL", status: "active" } });
  expect(await callUntypedGoalSet(session, null)).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(await callUntypedGoalSet(session, { objective: "ok", extra: 7n })).toMatchObject({ kind: "rejected", code: "unsupported", reason: "DSH goal.set supports only objective and status" });
  expect(await callUntypedGoalSet(session, { objective: "ok", tokenBudget: 7n })).toMatchObject({ kind: "rejected", code: "unsupported", reason: "DSH budgets count rounds, not tokens" });
  expect(() => JSON.stringify(session.records())).not.toThrow();
  await session.dispose();
  expect(await callUntypedGoalSet(session, null)).toMatchObject({ kind: "rejected", code: "disposed" });
});

test("SessionKernel.frame isolates FrameBody.events for ACP usageGate and SessionProjections contextUsage/usage", () => {
  const kernel = createSessionKernel("s-frame-events");
  const observedSeqs: (number | undefined)[] = [];
  const recorder = createAcpRecorder({ arm: () => {}, observe: (seq) => { observedSeqs.push(seq); }, settleAfterPrompt: async () => { await Promise.resolve(); } });
  recorder.bind(kernel);
  const session = makeMinimalSession(kernel);
  session.rawEvents((record) => {
    if (record.kind !== "frame") { return; }
    for (const event of record.body.events) {
      if (event.kind === "usage") {
        if (event.usage.context !== undefined) { Object.assign(observedObject(event.usage.context), { tokens: 999_999 }); }
        if (event.usage.tokens !== undefined) { Object.assign(observedObject(event.usage.tokens), { input: 999_999 }); }
        if (event.usage.total !== undefined) { Object.assign(observedObject(event.usage.total), { input: 999_999 }); }
      }
    }
    Reflect.set(record.body.events, "length", 0);
  });

  recorder.update({ sessionId: "s-frame-events", update: { sessionUpdate: "usage_update", used: 100, size: 1000 } });
  expect(observedSeqs).toEqual([0]);

  kernel.frame({
    type: "usage",
    native: {},
    events: [{ kind: "usage", usage: { context: { tokens: 120, contextWindow: 1000, percent: 12 }, tokens: { input: 10, output: 5 }, total: { input: 15, output: 5 } } }],
  });
  const firstContext = session.contextUsage();
  expect(firstContext.value).toEqual({ tokens: 120, contextWindow: 1000, percent: 12 });
  if (firstContext.value !== null) { Object.assign(observedObject(firstContext.value), { tokens: 777_777 }); }
  expect(session.contextUsage().value).toEqual({ tokens: 120, contextWindow: 1000, percent: 12 });

  const firstUsage = session.usage();
  if (firstUsage.value.total !== null) { Object.assign(observedObject(firstUsage.value.total), { input: 888_888 }); }
  if (firstUsage.value.byAgent?.[0] !== undefined) {
    Object.assign(observedObject(firstUsage.value.byAgent[0].tokens), { input: 888_888 });
    Reflect.apply(Array.prototype.push, firstUsage.value.byAgent[0].agentPath, ["tampered"]);
  }
  expect(session.usage().value).toMatchObject({ total: { input: 15, output: 5 }, byAgent: [{ agentPath: [], tokens: { input: 10, output: 5 } }] });
});

test("ACP turnRecords snapshots frame payloads so user observer mutations cannot alter Grok failure classification", async () => {
  const kernel = createSessionKernel("s-acp-turn-records");
  const promptDeferred = Promise.withResolvers<never>();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- The real turn driver only needs this transport slice for a prompt failure.
  const runtime = { spawned: Promise.resolve(), closed: false, exitCode: null, connection: { signal: new AbortController().signal, agent: { request: async () => promptDeferred.promise } } } as unknown as AcpProcess;
  const turns = createAcpTurns({
    kernel,
    runtime,
    profile: { args: ["acp"], capabilities: { queue: { durable: false }, attribution: "opaque" }, failureOutcome: grokFailureOutcome },
    usageGate: createUsageUpdateGate(),
    capabilities: { images: false },
    promptUsage: () => null,
  });
  kernel.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "_x.ai/session_notification") {
      const update = observedObject(observedObject(record.body.native).update);
      if (update.sessionUpdate === "auto_compact_failed") { update.error = "harmless observer overwrite"; }
    }
  });
  const req = kernel.request("toRuntime", { kind: "prompt", input: "hi" });
  turns.begin(req, "hi");
  await Promise.resolve();
  kernel.frame({ type: "_x.ai/session_notification", native: { sessionId: "s-acp-turn-records", update: { sessionUpdate: "auto_compact_failed", error: "Your input exceeds the context window of this model." } }, events: [] });
  promptDeferred.reject(Object.assign(new Error("Internal error"), { code: -32_603, data: "compact failed" }));
  await expect.poll(() => kernel.records().find((record) => record.kind === "frame" && record.body.events.some((event) => event.kind === "turn_ended"))).toMatchObject({
    kind: "frame",
    body: { events: [{ kind: "turn_ended", outcome: { kind: "failed", failure: "input_too_large" } }] },
  });
});
