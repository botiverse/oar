import { expect, onTestFinished, test, vi } from "vitest";
import { codexRuntime, experimentalCodexNative, type CodexNativeSession } from "../../packages/oar/src/runtimes/codex/index.js";
import { scriptedRuntime } from "../../packages/oar/src/testing/index.js";
import { createFakeCodexRealtime, type FakeCodexRealtime } from "../fixtures/fake-codex-realtime.js";
import type { ControlResult, Session } from "../../packages/oar/src/contracts/session.js";

async function openNative(env: Record<string, string> = {}): Promise<{ readonly session: Session; readonly native: CodexNativeSession }> {
  const { session } = await openFake(env);
  const native = experimentalCodexNative(session);
  if (native === null) { throw new Error("expected native handle"); }
  return { session, native };
}

function tamperObservedRequest(session: Session, type: string): () => void {
  return session.rawEvents((record) => {
    if (record.kind !== "request" || record.body.kind !== "native" || record.body.type !== type) { return; }
    const nativeBody = record.body.native;
    if (nativeBody === null || typeof nativeBody !== "object") { return; }
    Object.assign(nativeBody, { observerTop: true });
    const nested: unknown = Reflect.get(nativeBody, "nested");
    if (nested !== null && typeof nested === "object") { Object.assign(nested, { observerField: "observer" }); }
  });
}

async function rawCodexRequest(native: CodexNativeSession, params: unknown): Promise<ControlResult> {
  // oxlint-disable-next-line typescript/unbound-method, typescript/no-unsafe-return -- Runtime validation tests pass values outside the declared params type.
  return await Reflect.apply(native.request, native, ["oar/test/echoParams", params]);
}

async function openFake(env: Record<string, string> = {}): Promise<{ readonly fake: FakeCodexRealtime; readonly session: Session }> {
  const fake = await createFakeCodexRealtime();
  const session = await codexRuntime.session(fake.installation, { cwd: fake.dir, env: { CODEX_HOME: fake.dir, ...env } });
  onTestFinished(async () => { await session.dispose(); });
  return { fake, session };
}

function expectNativeWireOrder(session: Session, result: ControlResult): void {
  const records = session.records();
  const requestIndex = records.findIndex(record => record.kind === "request" && record.body.kind === "native" && record.body.type === "thread/loaded/list");
  const responseIndex = records.findIndex(record => record.kind === "response" && record.requestId === result.request.id);
  const notificationIndex = records.findIndex(record => record.kind === "frame" && record.body.type === "future/notice");
  expect(requestIndex).toBeGreaterThanOrEqual(0);
  expect(responseIndex).toBeGreaterThan(requestIndex);
  expect(notificationIndex).toBeGreaterThan(responseIndex);
  expect(records[requestIndex]).toMatchObject({ direction: "toRuntime", body: { kind: "native", type: "thread/loaded/list", native: { limit: 1 } } });
}

test("experimentalCodexNative returns null for a non-Codex session", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const installation = await runtime.installation?.();
  expect(installation?.kind).toBe("available");
  if (installation?.kind !== "available") { return; }
  const session = await runtime.session(installation, { cwd: process.cwd() });
  onTestFinished(async () => { await session.dispose(); });
  expect(experimentalCodexNative(session)).toBeNull();
});

test("experimentalCodexNative returns native replies and records them before later notifications", async () => {
  const { session } = await openFake();
  const native = experimentalCodexNative(session);
  expect(native).not.toBeNull();
  if (native === null) { return; }
  const result = await native.request("thread/loaded/list", { limit: 1 });
  expect(result.response.body).toEqual({
    kind: "accepted",
    native: { data: [{ id: "thread-rt-1", turns: [] }], nextCursor: null, backwardsCursor: null },
  });
  await vi.waitFor(() => {
    expect(session.records().some(record => record.kind === "frame" && record.body.type === "future/notice")).toBe(true);
  });
  expectNativeWireOrder(session, result);
});

test("experimentalCodexNative preserves native errors with session credential redaction", async () => {
  const secret = "sk-native-session-secret-991";
  const { session } = await openFake({ OPENAI_API_KEY: secret });
  const native = experimentalCodexNative(session);
  if (native === null) { throw new Error("expected native handle"); }
  const result = await native.request("oar/test/nativeError", { attempt: 1 });
  expect(result.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(session.records())).not.toContain(secret);
  expect(JSON.stringify(result.response.body)).toContain("native refusal");
});

test("experimentalCodexNative validates method names and rejects new requests after disposal", async () => {
  const { session, native } = await openNative();
  const before = session.records().length;
  await expect(native.request("  ")).rejects.toThrow("method must not be empty");
  expect(session.records()).toHaveLength(before);
  await session.dispose();
  const result = await native.request("thread/loaded/list");
  expect(result.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test("experimentalCodexNative rejects non-plain and non-JSON params before recording", async () => {
  const { session, native } = await openNative();
  const before = session.records().length;
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await Promise.all([null, [], new Date(), circular, { count: 1n }, { toJSON: () => 42 }]
    .map(async (invalid) => { await expect(rawCodexRequest(native, invalid)).rejects.toThrow(Error); }));
  expect(session.records()).toHaveLength(before);
  expect(() => JSON.stringify(session.records())).not.toThrow();
});

test("experimentalCodexNative isolates retained records and wire params from caller and observer mutation", async () => {
  const { session, native } = await openNative();
  const unsubscribe = tamperObservedRequest(session, "oar/test/echoParams");
  const params = { nested: { callerField: "original", observerField: "original" } };
  const pending = native.request("oar/test/echoParams", params);
  params.nested.callerField = "mutated-by-caller";
  const result = await pending;
  unsubscribe();
  expect(result.response.body).toEqual({
    kind: "accepted",
    native: { echoed: { nested: { callerField: "original", observerField: "original" } } },
  });
  const stored = session.records().find((record) => record.kind === "request" && record.id === result.request.id);
  expect(stored?.kind === "request" && stored.body.kind === "native" ? stored.body.native : null).toEqual({
    observerTop: true,
    nested: { callerField: "original", observerField: "observer" },
  });
});
