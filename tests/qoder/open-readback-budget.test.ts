import { afterEach, expect, test, vi } from "vitest";
import { qoderSession } from "../../packages/oar/src/runtimes/qoder/session.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const launch = vi.hoisted(() => ({ launchQoder: vi.fn() }));
vi.mock("../../packages/oar/src/runtimes/qoder/launch.js", () => launch);
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

const installation = { kind: "available", via: "executable", command: "fixture", version: "1.1.78" } as const;

/** A Qoder whose opening controls are answered late, or never for `silent`. */
function slowQoder(answerMs: number, silent?: string): FakeLineProcess {
  vi.useFakeTimers();
  const child = fakeLineProcess((line, process) => {
    const frame = asRecord(parseJson(line));
    const subtype = asRecord(frame?.request)?.subtype;
    if (typeof subtype !== "string" || subtype === silent) { return; }
    setTimeout(() => {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame?.request_id, response: {} } })}\n`);
    }, answerMs);
  });
  child.stdin.on("finish", () => { child.end(0); });
  launch.launchQoder.mockResolvedValue(Object.assign(child, { qoderVersion: "1.1.78" }));
  return child;
}

test("openReadbackTimeoutMs budgets initialize and the later opening controls", async () => {
  slowQoder(80_000);
  const opening = qoderSession(installation, { cwd: "/work", openReadbackTimeoutMs: 90_000 });
  await vi.advanceTimersByTimeAsync(160_000);
  const session = await opening;
  try { expect(session.status().value.kind).toBe("idle"); }
  finally { await session.dispose(); }
});

test.each(["initialize", "get_settings"])("%s past openReadbackTimeoutMs fails the open and closes the process", async (silent) => {
  const child = slowQoder(0, silent);
  const rejected = expect(qoderSession(installation, { cwd: "/work", openReadbackTimeoutMs: 90_000 })).rejects.toThrow(`${silent} within 90000 ms`);
  await vi.advanceTimersByTimeAsync(90_000);
  await rejected;
  expect(await child.exited).toBe(0);
});
