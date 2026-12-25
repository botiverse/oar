import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<(command: string, args: readonly string[]) => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.284" } as const;
const answers: Record<string, unknown> = {
  initialize: {},
  get_settings: { applied: { effort: "low" } },
  get_status: { sections: [{ title: "Session", rows: [{ label: "Session ID", value: "saved" }] }] },
  get_usage: { session: { model_usage: {} } },
};

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }); });
afterEach(() => { vi.useRealTimers(); spawnLineProcess.mockReset(); });

/** A claude on a busy machine: every opening readback is answered after 40 s. */
function slowClaude(): FakeLineProcess {
  const fake = fakeLineProcess((text, process) => {
    const message = asRecord(JSON.parse(text));
    const method = asRecord(message?.request)?.subtype;
    if (typeof method !== "string" || !(method in answers)) { return; }
    setTimeout(() => {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message?.request_id, response: answers[method] } })}\n`);
    }, 40_000);
  });
  spawnLineProcess.mockReturnValue(fake);
  return fake;
}

async function resume(budget?: number): Promise<unknown> {
  const outcome: { value?: unknown } = {};
  const open = async (): Promise<void> => {
    try {
      await claudeSession(installation, { cwd: "/work", resume: "saved", effort: "low", ...(budget === undefined ? {} : { openReadbackTimeoutMs: budget }) });
      outcome.value = "opened";
    } catch (error) { outcome.value = error; }
  };
  const opening = open();
  // Launching reads real files, so a real turn of the loop passes after each simulated second.
  for (let second = 0; second < 300 && outcome.value === undefined; second++) {
    // oxlint-disable-next-line no-await-in-loop -- each simulated second follows the one before it.
    await vi.advanceTimersByTimeAsync(1000);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    await setImmediate();
  }
  await opening;
  return outcome.value;
}

test("a resume whose readbacks each take 40 s opens inside a 60 s budget", async () => {
  slowClaude();
  await expect(resume(60_000)).resolves.toBe("opened");
});

test("the same resume without the option keeps the 30 s default", async () => {
  const fake = slowClaude();
  await expect(resume()).resolves.toMatchObject({ message: "claude did not answer initialize within 30000 ms, so resume saved cannot be confirmed" });
  expect(fake.killed()).toBe(true);
});
