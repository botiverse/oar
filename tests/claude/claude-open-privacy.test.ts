import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionOptions, RawEvent } from "../../packages/oar/src/index.js";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { getUsageAnswer, privateUsageValues, savedModelUsage } from "../fixtures/claude-usage.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<() => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "claude" } as const;
// Native 2.1.295 shape from an isolated config home; account identity is synthetic.
const fixture = readFileSync(new URL("../fixtures/claude-initialize-private.json", import.meta.url), "utf8");
const initialized = asRecord(JSON.parse(fixture));
// A resume's get_usage answer (#282) carries account data as well.
const privateValues = ["oar-private-account@example.test", "oar-private-organization", "oar-private-plan", "oar-private-user", "654321", ...privateUsageValues];
const options: SessionOptions[] = [
  { cwd: "/work", resume: "old-id" },
  { cwd: "/work", serviceTier: "fast" },
  { cwd: "/work", resume: "old-id", serviceTier: "fast", effort: "low" },
];

afterEach(() => { spawnLineProcess.mockReset(); vi.useRealTimers(); });

function statusResponse(sessionId: string): Record<string, unknown> {
  return { sections: [{ title: "Session", rows: [{ label: "Session ID", value: sessionId }, { label: "Email", value: "oar-private-account@example.test" }] }] };
}

function script(fastMode = "on", effort = "low", sessionId = "old-id"): FakeLineProcess {
  const fake = fakeLineProcess((text, child) => {
    const request = asRecord(JSON.parse(text));
    const method = asRecord(request?.request)?.subtype;
    if (method === "get_usage") {
      child.emit(`${JSON.stringify(getUsageAnswer(request?.request_id, savedModelUsage))}\n`);
      return;
    }
    const answers: Record<string, Record<string, unknown>> = {
      initialize: { ...initialized, fast_mode_state: fastMode },
      get_status: statusResponse(sessionId),
      get_settings: { effective: initialized, sources: [{ settings: initialized }], applied: { effort, account: "oar-private-account@example.test" } },
    };
    const response = typeof method === "string" ? answers[method] ?? { applied: { effort } } : { applied: { effort } };
    child.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request?.request_id, response } })}\n`);
  });
  spawnLineProcess.mockReturnValue(fake);
  return fake;
}

// oxlint-disable-next-line eslint/max-statements -- Keep open, replay, duplicate reply and disposal in one privacy scenario.
test.each(options)("opening keeps account details out of records and replay: %o", async (option) => {
  // Record timestamps can contain the synthetic account value 123456.
  vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(1_794_612_345_600);
  const fake = script();
  const session = await claudeSession(installation, option);
  const observed: RawEvent[] = [];
  session.rawEvents((record) => { observed.push(record); });
  try {
    // A duplicate answer after opening must remain private, too.
    const request = asRecord(JSON.parse(fake.written[0] ?? "null"));
    fake.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request?.request_id, response: initialized } })}\n`);
    const bodies = session.records().map((record) => record.body);
    if (option.effort === undefined) {
      expect(bodies).toEqual([{ kind: "open", placement: "auto" }, { kind: "opened", placement: "isolated" }]);
    } else {
      expect(bodies.slice(0, 2)).toEqual([{ kind: "open", placement: "auto" }, { kind: "opened", placement: "isolated" }]);
      expect(bodies).toHaveLength(3);
      expect(session.effort().value).toBe(option.effort);
    }
    expect(observed).toEqual([]);
    expect(session.serviceTier().value).toBeNull();
  } finally { await session.dispose(); }
  // Account data would be in a body, not the envelope's clock or sequence.
  for (const value of privateValues) {
    expect(JSON.stringify(session.records().map((record) => record.body))).not.toContain(value);
    expect(JSON.stringify(observed.map((record) => record.body))).not.toContain(value);
  }
});

test.each([
  { cwd: "/work", serviceTier: "fast" },
  { cwd: "/work", resume: "old-id", serviceTier: "fast" },
  { cwd: "/work", resume: "old-id", effort: "low" },
])("an opening mismatch never exposes private initialization in its error: %o", async (option) => {
  const fake = script("off", "high");
  const failure: unknown = await claudeSession(installation, option).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toHaveProperty("cause");
  for (const value of privateValues) {
    expect(inspect(failure, { depth: null })).not.toContain(value);
    expect(JSON.stringify(failure)).not.toContain(value);
  }
  expect(fake.killed()).toBe(true);
});
