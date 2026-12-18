import { afterEach, expect, test, vi } from "vitest";
import { experimentalCodexListThreadItems } from "../../packages/oar/src/runtimes/codex/index.js";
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

test("experimentalCodexListThreadItems forwards native filters, anchors and output deferral", async () => {
  const requests: { method: string; params: Record<string, unknown> | undefined }[] = [];
  spawnLineProcess.mockReturnValue(appServer((method, params) => {
    requests.push({ method, params });
    if (method === "thread/items/list") {
      return { data: [{ turnId: "turn-1", startedAtMs: 100, completedAtMs: 200, futureEntryField: 1, item: {
        id: "item-1", type: "agentMessage", text: "native-secret-value", futureItemField: 2,
      } }], nextCursor: "next-item", backwardsCursor: "previous-item" };
    }
    return {};
  }));
  await expect(experimentalCodexListThreadItems(installation, {
    threadId: "thread-native", turnId: "turn-1", cursor: { type: "item", itemId: "anchor" },
    limit: 10, sortDirection: "desc", deferOutput: {}, env: { OPENAI_API_KEY: "native-secret-value" },
  })).resolves.toEqual({ kind: "ok", data: [{ turnId: "turn-1", startedAtMs: 100, completedAtMs: 200, futureEntryField: 1, item: {
    id: "item-1", type: "agentMessage", text: "[redacted]", futureItemField: 2,
  } }], nextCursor: "next-item", backwardsCursor: "previous-item" });
  expect(requests.map(request => request.method)).toEqual(["initialize", "thread/items/list"]);
  expect(requests[1]?.params).toEqual({
    threadId: "thread-native", turnId: "turn-1", cursor: { type: "item", itemId: "anchor" },
    limit: 10, sortDirection: "desc", deferOutput: {},
  });
});

test("experimentalCodexListThreadItems defaults to one ascending thread page", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/items/list"
    ? { data: [{ turnId: "turn-1", item: { id: "item-1" } }], nextCursor: null, backwardsCursor: null }
    : {}));
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native" })).resolves.toEqual({
    kind: "ok", data: [{ turnId: "turn-1", item: { id: "item-1" } }], nextCursor: null, backwardsCursor: null,
  });
});

test("experimentalCodexListThreadItems distinguishes an old endpoint and unsupported installation", async () => {
  spawnLineProcess.mockReturnValue(fakeLineProcess((line, child) => {
    const message = asRecord(parseJson(line));
    if (typeof message?.id !== "number") { return; }
    if (message.method === "thread/items/list") {
      child.emit(`${JSON.stringify({ id: message.id, error: { code: -32_601, message: "unknown variant `thread/items/list`" } })}\n`);
    } else {
      child.emit(`${JSON.stringify({ id: message.id, result: {} })}\n`);
    }
  }));
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  await expect(experimentalCodexListThreadItems({ kind: "available", via: "bundled" }, { threadId: "thread-native" })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});

test.each([
  { data: [{}], nextCursor: null, backwardsCursor: null },
  { data: [{ turnId: "turn-1" }], nextCursor: null, backwardsCursor: null },
  { data: "bad", nextCursor: null, backwardsCursor: null },
  { data: [], nextCursor: 4, backwardsCursor: null },
])("experimentalCodexListThreadItems rejects malformed native pages %#", async (result) => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/items/list" ? result : {}));
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native" })).rejects.toThrow("Failed to list Codex thread items");
});

test("experimentalCodexListThreadItems validates identity and bounds startup", async () => {
  await expect(experimentalCodexListThreadItems(installation, { threadId: "  " })).rejects.toThrow("threadId must not be empty");
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native", turnId: " " })).rejects.toThrow("turnId must not be empty");
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native", cursor: { type: "item", itemId: "anchor" } })).rejects.toThrow("item anchor requires turnId");
  expect(spawnLineProcess).not.toHaveBeenCalled();
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native", timeoutMs: 20 })).rejects.toThrow("Failed to list Codex thread items");
  expect(child.killed()).toBe(true);
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native", timeoutMs: 0 })).rejects.toThrow(RangeError);
  await expect(experimentalCodexListThreadItems({ kind: "available", via: "bundled" }, { threadId: "thread-native", timeoutMs: 0 })).rejects.toThrow(RangeError);
});

test("experimentalCodexListThreadItems keeps kind ok when native payload carries a kind field", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/items/list"
    ? { kind: "unsupported", data: [{ turnId: "turn-1", item: { id: "item-1", type: "userMessage" } }], nextCursor: null, backwardsCursor: null }
    : {}));
  await expect(experimentalCodexListThreadItems(installation, { threadId: "thread-native" })).resolves.toEqual({
    kind: "ok", data: [{ turnId: "turn-1", item: { id: "item-1", type: "userMessage" } }], nextCursor: null, backwardsCursor: null,
  });
});
