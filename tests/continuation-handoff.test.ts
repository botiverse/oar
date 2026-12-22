import { describe, expect, test } from "vitest";
import { validateContinuationHandoff, type ContinuationHandoff } from "../packages/oar/src/index.js";

const valid: ContinuationHandoff = {
  version: 1,
  runtimeId: "codex",
  cwd: "C:/work/project",
  sessionId: "thread-1",
  streamId: "stream-2",
  cursor: { sessionId: "thread-1", afterSeq: 42 },
  model: "gpt-6-codex",
  effort: "high",
  graph: { nodes: [{ id: "thread-1" }], edges: [] },
  capabilities: { queue: { durable: true }, attribution: "nested", images: false },
  lastObserved: { seq: 42, status: "idle" },
  next: { kind: "resume" },
};

describe("continuation handoff", () => {
  test("survives JSON persistence and validates without native transcript parsing", () => {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- The artifact contract is explicitly JSON-serializable.
    const roundTrip: unknown = JSON.parse(JSON.stringify(valid));
    expect(validateContinuationHandoff(roundTrip, { runtimeId: "codex", sessionId: "thread-1", cwd: "C:/work/project", retainedFromSeq: 10, lastSeq: 42 })).toEqual({ kind: "accepted", handoff: valid });
  });

  test.each([
    ["runtime mismatch", { runtimeId: "claude" }, "runtime_mismatch"],
    ["session mismatch", { sessionId: "thread-2" }, "session_mismatch"],
    ["cwd mismatch", { cwd: "C:/other" }, "cwd_mismatch"],
    ["stale cursor", { retainedFromSeq: 44 }, "stale_cursor"],
    ["future cursor", { lastSeq: 41 }, "stale_cursor"],
  ] as const)("rejects a %s before a native resume", (_name, context, code) => {
    expect(validateContinuationHandoff(valid, context)).toMatchObject({ kind: "rejected", code });
  });

  test("rejects malformed artifacts and preserves an explicit host rejection", () => {
    expect(validateContinuationHandoff({ ...valid, cursor: { sessionId: "other", afterSeq: 42 } })).toMatchObject({ kind: "rejected", code: "invalid" });
    const rejected = { ...valid, next: { kind: "reject" as const, code: "unsupported" as const, reason: "worker lacks the required capability" } };
    expect(validateContinuationHandoff(rejected)).toEqual({ kind: "accepted", handoff: rejected });
  });
});
