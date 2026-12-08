/* oxlint-disable import/max-dependencies -- Cross-runtime timer-bounds regression suite imports each covered entry point directly. */
import { expect, test } from "vitest";
import { createSubagents } from "../packages/oar/src/agents/crew.js";
import { museRuntime } from "../packages/oar/src/index.js";
import { createTextCoalescer } from "../packages/oar/src/observe/events.js";
import { readCursorAuthStatus } from "../packages/oar/src/runtimes/cursor/auth-status.js";
import { kapRequest } from "../packages/oar/src/runtimes/kimi/kap-protocol.js";
import { createPiListModels } from "../packages/oar/src/runtimes/pi/list-models.js";
import { runIsolated } from "../packages/oar/src/shared/executable/isolated.js";
import { loginBounds } from "../packages/oar/src/shared/login.js";
import { runLogoutCommand } from "../packages/oar/src/shared/logout.js";
import { MAX_TIMER_MS } from "../packages/oar/src/shared/timer.js";
import { readReleaseSource } from "../packages/oar/src/shared/update.js";

const OVERFLOW_TIMEOUTS = [MAX_TIMER_MS + 1, Number.MAX_SAFE_INTEGER] as const;

test("loginBounds, runLogoutCommand, readReleaseSource, runIsolated, and install reject invalid or overflowing timeoutMs", async () => {
  for (const timeoutMs of [0, -1, Number.NaN, ...OVERFLOW_TIMEOUTS]) {
    expect(() => loginBounds(undefined, timeoutMs)).toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each invalid timeout independently.
    await expect(runLogoutCommand(process.execPath, ["-e", "process.exit(0)"], process.env, timeoutMs)).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each invalid timeout independently.
    await expect(readReleaseSource("http://127.0.0.1:1/never", timeoutMs)).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each invalid timeout independently.
    await expect(runIsolated(process.execPath, ["-e", "process.exit(0)"], { env: process.env, timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each invalid timeout independently.
    await expect(museRuntime.install({ timeoutMs })).rejects.toThrow(RangeError);
  }
});

test("cursor auth, pi listModels, kapRequest, crew.wait, and createTextCoalescer reject overflowing durations", async () => {
  const piListModels = createPiListModels(async () => ({ getAvailable: async () => [] }));
  const crew = createSubagents();
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(readCursorAuthStatus({ login: async () => undefined, status: async () => ({ status: "logged-out" }) }, timeoutMs)).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(piListModels({ kind: "available", via: "bundled" }, { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(kapRequest("http://127.0.0.1:1", "tok", "/sessions", { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(crew.wait({ timeoutMs })).rejects.toThrow(RangeError);
    expect(() => createTextCoalescer(() => {}, { maxHoldMs: timeoutMs })).toThrow(RangeError);
  }
  expect(await crew.wait({ timeoutMs: 0 })).toEqual([]);
  expect(() => createTextCoalescer(() => {}, { maxHoldMs: 0 })).not.toThrow();
});
