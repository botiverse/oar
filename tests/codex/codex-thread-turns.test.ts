import { afterEach, expect, test, vi } from "vitest";
import { experimentalCodexListThreadTurns } from "../../packages/oar/src/runtimes/codex/index.js";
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

test("experimentalCodexListThreadTurns forwards native pagination and preserves turn items", async () => {
  const requests: { method: string; params: Record<string, unknown> | undefined }[] = [];
  spawnLineProcess.mockReturnValue(appServer((method, params) => {
    requests.push({ method, params });
    if (method === "thread/turns/list") {
      return { data: [{ id: "turn-1", itemsView: "full", futureTurnField: 1, items: [
        { id: "item-1", type: "agentMessage", text: "native-secret-value", futureItemField: 2 },
      ] }], nextCursor: "next-turn", backwardsCursor: "previous-turn" };
    }
    return {};
  }));
  await expect(experimentalCodexListThreadTurns(installation, {
    threadId: "thread-native", cursor: "before", limit: 10, sortDirection: "asc", itemsView: "full",
    env: { OPENAI_API_KEY: "native-secret-value" },
  })).resolves.toEqual({ kind: "ok", data: [{ id: "turn-1", itemsView: "full", futureTurnField: 1, items: [
    { id: "item-1", type: "agentMessage", text: "[redacted]", futureItemField: 2 },
  ] }], nextCursor: "next-turn", backwardsCursor: "previous-turn" });
  expect(requests.map(request => request.method)).toEqual(["initialize", "thread/turns/list"]);
  expect(requests[1]?.params).toEqual({
    threadId: "thread-native", cursor: "before", limit: 10, sortDirection: "asc", itemsView: "full",
  });
});

test("experimentalCodexListThreadTurns defaults to one summary page", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/turns/list"
    ? { data: [{ id: "turn-1", items: [] }], nextCursor: null, backwardsCursor: null }
    : {}));
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native" })).resolves.toEqual({
    kind: "ok", data: [{ id: "turn-1", items: [] }], nextCursor: null, backwardsCursor: null,
  });
});

test("experimentalCodexListThreadTurns distinguishes an old endpoint and unsupported installation", async () => {
  spawnLineProcess.mockReturnValue(fakeLineProcess((line, child) => {
    const message = asRecord(parseJson(line));
    if (typeof message?.id !== "number") { return; }
    if (message.method === "thread/turns/list") {
      child.emit(`${JSON.stringify({ id: message.id, error: { code: -32_601, message: "unknown variant `thread/turns/list`" } })}\n`);
    } else {
      child.emit(`${JSON.stringify({ id: message.id, result: {} })}\n`);
    }
  }));
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  await expect(experimentalCodexListThreadTurns({ kind: "available", via: "bundled" }, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});

test.each([
  { data: [{}], nextCursor: null, backwardsCursor: null },
  { data: "bad", nextCursor: null, backwardsCursor: null },
  { data: [], nextCursor: 4, backwardsCursor: null },
])("experimentalCodexListThreadTurns rejects malformed native pages %#", async (result) => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/turns/list" ? result : {}));
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native" })).rejects.toThrow("Failed to list Codex thread turns");
});

test("experimentalCodexListThreadTurns validates identity and bounds startup", async () => {
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "  " })).rejects.toThrow("threadId must not be empty");
  expect(spawnLineProcess).not.toHaveBeenCalled();
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native", timeoutMs: 20 })).rejects.toThrow("Failed to list Codex thread turns");
  expect(child.killed()).toBe(true);
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native", timeoutMs: 0 })).rejects.toThrow(RangeError);
  await expect(experimentalCodexListThreadTurns({ kind: "available", via: "bundled" }, { threadId: "thread-native", timeoutMs: 0 })).rejects.toThrow(RangeError);
});

test("experimentalCodexListThreadTurns keeps kind ok when native payload carries a kind field", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/turns/list"
    ? { kind: "unsupported", data: [{ id: "turn-1" }], nextCursor: null, backwardsCursor: null }
    : {}));
  await expect(experimentalCodexListThreadTurns(installation, { threadId: "thread-native" })).resolves.toEqual({
    kind: "ok", data: [{ id: "turn-1" }], nextCursor: null, backwardsCursor: null,
  });
});
