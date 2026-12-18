import { expect, test } from "vitest";
import { experimentalOpencodeListSessions } from "../../packages/oar/src/runtimes/opencode/index.js";
import createFakeAcpSessionList from "../fixtures/fake-acp-session-list.js";

test("experimentalOpencodeListSessions forwards native filters and preserves native session fields", async () => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, {
    cwd: process.cwd(), cursor: "before", env: { OPENAI_API_KEY: "native-secret-value" },
  })).resolves.toEqual({
    kind: "ok",
    sessions: [{ sessionId: "session-native", cwd: "/workspace", title: "[redacted]", updatedAt: "2026-12-18T00:00:00Z", futureNativeField: { kept: true } }],
    nextCursor: "next-native",
    _meta: { requestParams: { cwd: process.cwd(), cursor: "before" } },
  });
});

test("experimentalOpencodeListSessions resolves relative cwd and omits a null cursor", async () => {
  const installation = await createFakeAcpSessionList();
  const page = await experimentalOpencodeListSessions(installation, { cwd: ".", cursor: null });
  expect(page).toMatchObject({ kind: "ok", _meta: { requestParams: { cwd: process.cwd() } } });
});

test("experimentalOpencodeListSessions refuses an unadvertised list capability", async () => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, { env: { FAKE_ACP_MODE: "no_list_capability" } })).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
});

test("experimentalOpencodeListSessions supports omitted params and an absent cursor", async () => {
  const installation = await createFakeAcpSessionList();
  const page = await experimentalOpencodeListSessions(installation, { env: { FAKE_ACP_MODE: "no_cursor" } });
  expect(page.kind).toBe("ok");
  if (page.kind !== "ok") { return; }
  expect(page.sessions).toEqual([]);
  expect("nextCursor" in page).toBe(false);
  expect(page).toMatchObject({ _meta: { requestParams: {} } });
});

test("experimentalOpencodeListSessions distinguishes an old endpoint and unsupported installation", async () => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, { env: { FAKE_ACP_MODE: "endpoint_unavailable" } })).resolves.toEqual({ kind: "unsupported", reason: "endpoint_unavailable" });
  await expect(experimentalOpencodeListSessions({ kind: "available", via: "bundled" })).resolves.toEqual({ kind: "unsupported", reason: "unsupported_installation" });
});

test.each(["bad_sessions", "missing_cwd", "bad_cursor"])("experimentalOpencodeListSessions rejects malformed native page %s", async (mode) => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, { env: { FAKE_ACP_MODE: mode } })).rejects.toThrow("Failed to list OpenCode sessions");
});

test("experimentalOpencodeListSessions subtracts initialization time only once", async () => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, {
    env: { FAKE_ACP_MODE: "slow_initialize" }, timeoutMs: 2000,
  })).resolves.toMatchObject({ kind: "ok" });
});

test("experimentalOpencodeListSessions bounds startup and validates its deadline", async () => {
  const installation = await createFakeAcpSessionList();
  await expect(experimentalOpencodeListSessions(installation, { env: { FAKE_ACP_MODE: "hang" }, timeoutMs: 30 })).rejects.toThrow("Failed to list OpenCode sessions");
  await expect(experimentalOpencodeListSessions(installation, { timeoutMs: 0 })).rejects.toThrow(RangeError);
  await expect(experimentalOpencodeListSessions({ kind: "available", via: "bundled" }, { timeoutMs: 0 })).rejects.toThrow(RangeError);
});
