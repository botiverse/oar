/* oxlint-disable max-statements -- Streamed mutation and redaction assertions verify live, retained, and replayed views together. */
import { inspect } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import type { RawEvent } from "../../packages/oar/src/contracts/session.js";
import { piSession } from "../../packages/oar/src/runtimes/pi/session.js";
import { snapshotPiNative } from "../../packages/oar/src/runtimes/pi/snapshot.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import piPreflightFixture from "../fixtures/pi-preflight.js";

const mocks = vi.hoisted(() => ({ sdk: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/pi/open.js", async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()), openPiAgentSession: mocks.sdk,
}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });

function streamMutatedAssistant(emit: (event: Record<string, unknown>) => void, chunks: readonly string[]): void {
  const textBlock = { type: "text", text: "" };
  const sharedMessage: { role: string; content: { type: string; text: string }[] } = { role: "assistant", content: [] };
  emit({ type: "message_start", message: sharedMessage });
  sharedMessage.content.push(textBlock);
  emit({ type: "message_update", message: sharedMessage, assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: sharedMessage } });
  for (const delta of chunks) {
    textBlock.text += delta;
    emit({ type: "message_update", message: sharedMessage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: sharedMessage } });
  }
  emit({ type: "message_end", message: sharedMessage });
  emit({ type: "turn_end", message: sharedMessage, toolResults: [] });
}

test("snapshotPiNative copies nested data and tolerates cycles, functions, symbols, throwing getters, and Errors", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const nested = { text: "before" };
  const cause = Object.assign(new Error("root cause"), { code: "E_INNER" });
  const error = Object.assign(new TypeError("outer boom", { cause }), { status: 500 });
  const cyclic: Record<string, unknown> = {
    nested,
    list: [1, () => "fn", Symbol("s")],
    fn: () => "ignored",
    sym: Symbol("ignored"),
    date: new Date(1_700_000_000_000),
    pattern: /abc/giu,
    bytes,
    map: new Map([["k", { v: 1 }]]),
    set: new Set([{ v: 2 }]),
    error,
  };
  cyclic.self = cyclic;
  Object.defineProperty(cyclic, "badGetter", { enumerable: true, get() { throw new Error("getter failed"); } });

  const raw = snapshotPiNative(cyclic);
  const copy = asRecord(raw);
  nested.text = "after";
  bytes[0] = 99;
  expect(Object.is(copy?.self, raw)).toBe(true);
  expect(Object.is(copy?.self, cyclic)).toBe(false);
  expect(copy?.nested).toEqual({ text: "before" });
  expect(copy?.list).toEqual([1, undefined, undefined]);
  expect(copy !== null && "fn" in copy).toBe(false);
  expect(copy !== null && "sym" in copy).toBe(false);
  expect(copy !== null && "badGetter" in copy).toBe(false);
  expect(copy?.bytes).toEqual(new Uint8Array([1, 2, 3]));
  expect(copy?.error).toMatchObject({ name: "TypeError", message: "outer boom", status: 500, cause: { name: "Error", message: "root cause", code: "E_INNER" } });
});

test("in-process Pi snapshots live streaming events so streamed credentials never leak into records() or cursor replay", async () => {
  const secret = "sk-pi-stream-canary-123456789";
  const native = piPreflightFixture();
  mocks.sdk.mockResolvedValue(native.sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd(), env: { OPENAI_API_KEY: secret } });
  const live: RawEvent[] = [];
  session.rawEvents((record) => { live.push(record); });
  try {
    await session.prompt("hello");
    streamMutatedAssistant(native.emit, ["key=", secret.slice(0, 10), secret.slice(10), " done"]);
    native.end();
    const replay: RawEvent[] = [];
    session.rawEvents((record) => { replay.push(record); }, { sessionId: session.id, afterSeq: -1 });
    for (const view of [live, session.records(), replay]) {
      expect(JSON.stringify(view)).not.toContain(secret);
      expect(inspect(view, { depth: null })).not.toContain(secret);
    }
    const ended = session.records().find((record) => record.kind === "frame" && record.body.type === "message_end");
    expect(JSON.stringify(ended)).toContain("key=[redacted] done");
  } finally { native.release(); await session.dispose(); }
});

test("in-process Pi keeps retained message_start immutable and identical to the live snapshot without credentials", async () => {
  const native = piPreflightFixture();
  mocks.sdk.mockResolvedValue(native.sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  let liveStartJson = "";
  session.rawEvents((record) => {
    if (record.kind === "frame" && record.body.type === "message_start") { liveStartJson = JSON.stringify(record); }
  });
  try {
    await session.prompt("hello");
    streamMutatedAssistant(native.emit, ["alpha ", "beta"]);
    native.end();
    const retainedStart = session.records().find((record) => record.kind === "frame" && record.body.type === "message_start");
    const replay: RawEvent[] = [];
    session.rawEvents((record) => { replay.push(record); }, { sessionId: session.id, afterSeq: -1 });
    const replayedStart = replay.find((record) => record.kind === "frame" && record.body.type === "message_start");
    expect(liveStartJson).toContain('"content":[]');
    expect(JSON.stringify(retainedStart)).toBe(liveStartJson);
    expect(JSON.stringify(replayedStart)).toBe(liveStartJson);
  } finally { native.release(); await session.dispose(); }
});

test("in-process Pi snapshots and redacts mutable extension_error payloads without throwing on non-cloneable fields", async () => {
  const secret = "sk-pi-extension-err-canary-999";
  const native = piPreflightFixture();
  const extErr: Record<string, unknown> = {
    extensionPath: "/ext/test.ts",
    event: "turn_start",
    error: `failed with ${secret}`,
    helper: () => secret,
    detail: new Error(`boom ${secret}`),
  };
  extErr.self = extErr;
  vi.spyOn(native.sdk, "bindExtensions").mockImplementation(async (bindings?: { onError?: (err: unknown) => void }) => {
    bindings?.onError?.(extErr);
    extErr.error = "mutated later";
  });
  mocks.sdk.mockResolvedValue(native.sdk);
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd(), env: { OPENAI_API_KEY: secret } });
  try {
    const frame = session.records().find((record) => record.kind === "frame" && record.body.type === "extension_error");
    const payload = frame?.kind === "frame" ? asRecord(frame.body.native) : null;
    expect(payload).not.toBeNull();
    expect(inspect(frame, { depth: null })).not.toContain(secret);
    expect(payload?.error).toBe("failed with [redacted]");
    expect(payload?.detail).toMatchObject({ name: "Error", message: "boom [redacted]" });
  } finally { native.release(); await session.dispose(); }
});
