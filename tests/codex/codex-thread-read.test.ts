import { afterEach, expect, test, vi } from "vitest";
import { experimentalCodexReadThread } from "../../packages/oar/src/runtimes/codex/index.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<(command: string, args: readonly string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const installation = { kind: "available", via: "executable", command: "codex", version: "0.175.0" } as const;

afterEach(() => { spawnLineProcess.mockReset(); });

function appServer(reply: (method: string, params: Record<string, unknown> | undefined) => Record<string, unknown>): FakeLineProcess {
  return fakeLineProcess((line, child) => {
    const message = asRecord(parseJson(line));
    if (typeof message?.id !== "number" || typeof message.method !== "string") { return; }
    const result = reply(message.method, asRecord(message.params) ?? undefined);
    child.emit(`${JSON.stringify({ id: message.id, result })}\n`);
  });
}

test("experimentalCodexReadThread preserves native turns and items without resuming", async () => {
  const requests: { method: string; params: Record<string, unknown> | undefined }[] = [];
  spawnLineProcess.mockReturnValue(appServer((method, params) => {
    requests.push({ method, params });
    if (method === "thread/read") {
      return { thread: {
        id: "thread-native", name: "Native history", futureThreadField: 1,
        turns: [{ id: "turn-1", status: "completed", futureTurnField: 2, items: [
          { id: "item-1", type: "userMessage", content: "native-secret-value", futureItemField: 3 },
        ] }],
      } };
    }
    return {};
  }));
  await expect(experimentalCodexReadThread(installation, {
    threadId: "thread-native", includeTurns: true, env: { OPENAI_API_KEY: "native-secret-value" },
  })).resolves.toEqual({ kind: "ok", thread: {
    id: "thread-native", name: "Native history", futureThreadField: 1,
    turns: [{ id: "turn-1", status: "completed", futureTurnField: 2, items: [
      { id: "item-1", type: "userMessage", content: "[redacted]", futureItemField: 3 },
    ] }],
  } });
  expect(requests.map(request => request.method)).toEqual(["initialize", "thread/read"]);
  expect(requests[1]?.params).toEqual({ threadId: "thread-native", includeTurns: true });
});

test("experimentalCodexReadThread defaults to a metadata-only native read", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/read"
    ? { thread: { id: "thread-native", turns: [] } }
    : {}));
  await expect(experimentalCodexReadThread(installation, { threadId: "thread-native" })).resolves.toEqual({
    kind: "ok", thread: { id: "thread-native", turns: [] },
  });
});

test("experimentalCodexReadThread distinguishes an old endpoint and unsupported installation", async () => {
  spawnLineProcess.mockReturnValue(fakeLineProcess((line, child) => {
    const message = asRecord(parseJson(line));
    if (typeof message?.id !== "number") { return; }
    if (message.method === "thread/read") {
      child.emit(`${JSON.stringify({ id: message.id, error: { code: -32_601, message: "unknown variant `thread/read`" } })}\n`);
    } else {
      child.emit(`${JSON.stringify({ id: message.id, result: {} })}\n`);
    }
  }));
  await expect(experimentalCodexReadThread(installation, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  await expect(experimentalCodexReadThread({ kind: "available", via: "bundled" }, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});

test.each([
  {},
  { thread: {} },
  { thread: { id: "thread-native", turns: [{}] } },
  { thread: { id: "thread-native", turns: [{ id: "turn-1", items: [null] }] } },
])("experimentalCodexReadThread rejects malformed native history %#", async (result) => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/read" ? result : {}));
  await expect(experimentalCodexReadThread(installation, { threadId: "thread-native", includeTurns: true })).rejects.toThrow("Failed to read Codex thread");
});

test("experimentalCodexReadThread validates identity and bounds startup", async () => {
  await expect(experimentalCodexReadThread(installation, { threadId: "  " })).rejects.toThrow("threadId must not be empty");
  expect(spawnLineProcess).not.toHaveBeenCalled();
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  await expect(experimentalCodexReadThread(installation, { threadId: "thread-native", timeoutMs: 20 })).rejects.toThrow("Failed to read Codex thread");
  expect(child.killed()).toBe(true);
  await expect(experimentalCodexReadThread(installation, { threadId: "thread-native", timeoutMs: 0 })).rejects.toThrow(RangeError);
});
