import { expectReaderEnvironment, readerEnvironment } from "../fixtures/reader-environment.js";
import { afterEach, expect, test, vi } from "vitest";
import { experimentalCodexListThreads } from "../../packages/oar/src/runtimes/codex/index.js";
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

test("experimentalCodexListThreads forwards native filters and preserves native thread metadata", async () => {
  const requests: { method: string; params: Record<string, unknown> | undefined }[] = [];
  const env = { ...readerEnvironment(), OPENAI_API_KEY: "native-secret-value" };
  spawnLineProcess.mockReturnValue(appServer((method, params) => {
    requests.push({ method, params });
    if (method === "thread/list") {
      return {
        data: [{
          id: "thread-native", sessionId: "session-native", parentThreadId: null,
          preview: "native-secret-value", cwd: "/workspace", name: "Resume me",
          createdAt: 100, updatedAt: 200, model: "gpt-5.4", futureNativeField: { kept: true },
        }],
        nextCursor: "next-native", backwardsCursor: null,
      };
    }
    return {};
  }));
  await expect(experimentalCodexListThreads(installation, {
    cursor: "before", limit: 25, includedThreadIds: ["thread-native"], excludedThreadIds: ["other"],
    sortKey: "updated_at", sortDirection: "asc", modelProviders: ["openai"], sourceKinds: ["appServer"],
    originators: ["oar"], archived: false, sectionId: "section-1", cwd: ["/workspace"],
    useStateDbOnly: true, searchTerm: "resume", currentAccountOnly: true, env,
  })).resolves.toEqual({
    kind: "ok",
    data: [{
      id: "thread-native", sessionId: "session-native", parentThreadId: null,
      preview: "[redacted]", cwd: "/workspace", name: "Resume me",
      createdAt: 100, updatedAt: 200, model: "gpt-5.4", futureNativeField: { kept: true },
    }],
    nextCursor: "next-native", backwardsCursor: null,
  });
  expect(requests.find(request => request.method === "thread/list")?.params).toEqual({
    cursor: "before", limit: 25, includedThreadIds: ["thread-native"], excludedThreadIds: ["other"],
    sortKey: "updated_at", sortDirection: "asc", modelProviders: ["openai"], sourceKinds: ["appServer"],
    originators: ["oar"], archived: false, sectionId: "section-1", cwd: ["/workspace"],
    useStateDbOnly: true, searchTerm: "resume", currentAccountOnly: true,
  });
  expectReaderEnvironment(spawnLineProcess.mock.calls[0]?.[2]?.env);
});

test("experimentalCodexListThreads exposes one native page without following its cursor", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/list"
    ? { data: [{ id: "one" }], nextCursor: "page-two", backwardsCursor: "page-zero" }
    : {}));
  await expect(experimentalCodexListThreads(installation)).resolves.toEqual({
    kind: "ok", data: [{ id: "one" }], nextCursor: "page-two", backwardsCursor: "page-zero",
  });
});

test("experimentalCodexListThreads distinguishes an old endpoint and unsupported installation", async () => {
  spawnLineProcess.mockReturnValue(fakeLineProcess((line, child) => {
    const message = asRecord(parseJson(line));
    if (typeof message?.id !== "number") { return; }
    if (message.method === "thread/list") {
      child.emit(`${JSON.stringify({ id: message.id, error: { code: -32_601, message: "unknown variant `thread/list`" } })}\n`);
    } else {
      child.emit(`${JSON.stringify({ id: message.id, result: {} })}\n`);
    }
  }));
  await expect(experimentalCodexListThreads(installation)).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  await expect(experimentalCodexListThreads({ kind: "available", via: "bundled" })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});

test.each([
  { data: [{}], nextCursor: null, backwardsCursor: null },
  { data: "bad", nextCursor: null, backwardsCursor: null },
  { data: [], nextCursor: 4, backwardsCursor: null },
])("experimentalCodexListThreads rejects malformed native page %#", async (page) => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/list" ? page : {}));
  await expect(experimentalCodexListThreads(installation)).rejects.toThrow("Failed to list Codex threads");
});

test("experimentalCodexListThreads bounds startup and validates its deadline", async () => {
  const child = fakeLineProcess();
  spawnLineProcess.mockReturnValue(child);
  await expect(experimentalCodexListThreads(installation, { timeoutMs: 20 })).rejects.toThrow("Failed to list Codex threads");
  expect(child.killed()).toBe(true);
  await expect(experimentalCodexListThreads(installation, { timeoutMs: 0 })).rejects.toThrow(RangeError);
  await expect(experimentalCodexListThreads({ kind: "available", via: "bundled" }, { timeoutMs: 0 })).rejects.toThrow(RangeError);
});

test("experimentalCodexListThreads keeps kind ok when native payload carries a kind field", async () => {
  spawnLineProcess.mockReturnValue(appServer(method => method === "thread/list"
    ? { kind: "unsupported", reason: "spoofed", data: [{ id: "one" }], nextCursor: null, backwardsCursor: null }
    : {}));
  await expect(experimentalCodexListThreads(installation)).resolves.toEqual({
    kind: "ok", reason: "spoofed", data: [{ id: "one" }], nextCursor: null, backwardsCursor: null,
  });
});
