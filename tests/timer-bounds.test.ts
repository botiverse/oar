import { expect, test } from "vitest";
import { antigravityRuntime, kimiRuntime, promptAndWait } from "../packages/oar/src/index.js";
import { piRpcReadTimeout } from "../packages/oar/src/runtimes/pi/rpc/read.js";
import { qwenProviderAuth } from "../packages/oar/src/runtimes/qwen/provider-auth-rpc.js";
import { assertQueryTimeout } from "../packages/oar/src/shared/executable/query.js";
import { runExecutable } from "../packages/oar/src/shared/executable/run.js";
import { manualCompaction } from "../packages/oar/src/shared/manual-compaction.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { MAX_TIMER_MS } from "../packages/oar/src/shared/timer.js";
import { startMockSession } from "../sea-trial/fixtures/mock-session.js";

const OVERFLOW_TIMEOUTS = [MAX_TIMER_MS + 1, Number.MAX_SAFE_INTEGER] as const;
const fakeExecutable = { kind: "available", via: "executable", command: "/nonexistent/tool", version: "1.0.0" } as const;

test("assertQueryTimeout, piRpcReadTimeout, and qwenProviderAuth reject values exceeding MAX_TIMER_MS", () => {
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    expect(() => { assertQueryTimeout(timeoutMs); }).toThrow(RangeError);
    expect(() => piRpcReadTimeout({ cwd: process.cwd(), timeoutMs })).toThrow(RangeError);
    expect(() => qwenProviderAuth(fakeExecutable, { cwd: process.cwd(), timeoutMs })).toThrow(RangeError);
  }
  expect(() => { assertQueryTimeout(MAX_TIMER_MS); }).not.toThrow();
  expect(piRpcReadTimeout({ cwd: process.cwd(), timeoutMs: MAX_TIMER_MS })).toBe(MAX_TIMER_MS);
});

test("skills readers and runExecutable reject values exceeding MAX_TIMER_MS", async () => {
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(antigravityRuntime.skills(fakeExecutable, { cwd: process.cwd(), timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(kimiRuntime.skills(fakeExecutable, { cwd: process.cwd(), timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    const ran = await runExecutable(process.execPath, ["-e", "process.exit(0)"], { timeoutMs });
    expect(ran.ok).toBe(false);
    expect(ran.diagnostics?.error?.code).toBe("ERR_OUT_OF_RANGE");
  }
});

test("manualCompaction rejects timeoutMs exceeding MAX_TIMER_MS", async () => {
  const kernel = createSessionKernel("timer-bounds");
  const compaction = manualCompaction(kernel, {
    busy: () => false,
    busyReason: "busy",
    create: () => ({ start: () => {}, observe: () => null }),
  });
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each boundary value independently.
    await expect(compaction.compact({ timeoutMs })).rejects.toThrow(RangeError);
  }
});

test("promptAndWait rejects invalid or overflowing timeoutMs before prompting and keeps zero-delay interruption", async () => {
  const session = await startMockSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  try {
    for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, ...OVERFLOW_TIMEOUTS]) {
      // oxlint-disable-next-line no-await-in-loop -- Verify each invalid timeout rejects before prompting.
      await expect(promptAndWait(session, "should not run", { timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(session.records().filter((record) => record.kind === "request" && record.body.kind === "prompt")).toHaveLength(0);
    const zero = await promptAndWait(session, "hang", { timeoutMs: 0 });
    expect(zero.kind).toBe("interrupted");
  } finally {
    await session.dispose();
  }
});
