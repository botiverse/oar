import selection from "../fixtures/antigravity-cli-1.5.0-config.json" with { type: "json" };
import { RequestError } from "../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { runExecutable } from "../../packages/oar/src/shared/executable/index.js";
import { antigravityListModels } from "../../packages/oar/src/runtimes/antigravity/list-models.js";

const calls = vi.hoisted((): string[] => []);
// The ACP tree's exit, held by a test to fire the deadline while the tree is still stopping.
const tree = vi.hoisted((): { exit: Promise<unknown> } => ({ exit: Promise.resolve(0) }));
const acp = vi.hoisted(() => ({
  request: vi.fn<(method: string, params?: unknown) => Promise<unknown>>(),
}));

vi.mock("../../packages/oar/src/shared/acp/process.js", () => ({
  startAcpProcess: vi.fn(() => ({
    connection: { agent: { request: acp.request } },
    spawned: Promise.resolve(),
    exited: tree.exit,
    closed: false,
    exitCode: null,
    kill: () => { calls.push("kill"); },
  })),
  // oxlint-disable-next-line eslint/max-params -- Mirrors the production deadline wrapper signature.
  withAcpDeadline: vi.fn(async (_runtime: unknown, _method: string, _timeoutMs: number | null, send: () => Promise<unknown>) => send()),
}));

vi.mock("../../packages/oar/src/shared/executable/index.js", async (importOriginal) => ({
  ...await importOriginal<object>(),
  runExecutable: vi.fn(async (_command: string, args: readonly string[]) => {
    calls.push(args.join(" "));
    return { ok: true, stdout: "", stderr: "", exitCode: 0 };
  }),
}));

afterEach(() => {
  calls.length = 0;
  tree.exit = Promise.resolve(0);
  vi.clearAllMocks();
});

const SESSION = "7c99269d-409e-4805-b7f0-62438425b6e1";
const CLEAN = `conversations clean --yes ${SESSION}`;
const DEFAULT_PROFILE = { GEMINI_HOME: null };

function installation(version: string) {
  return { kind: "available", via: "executable", command: "agy", version } as const;
}

function answer(sessionId: string, onClose: () => Promise<unknown> = async () => ({})): void {
  acp.request.mockImplementation(async (method) => {
    if (method === "initialize") { return { agentCapabilities: { sessionCapabilities: { close: {} } } }; }
    if (method === "session/new") { return { sessionId, ...selection }; }
    if (method === "session/close") { return onClose(); }
    throw new RequestError(-32_601, `unsupported ${method}`);
  });
}

test("agy 1.5.19 deletes the listing's saved conversation after its ACP process stops", async () => {
  answer(SESSION);
  await expect(antigravityListModels(installation("1.5.19"), { env: DEFAULT_PROFILE })).resolves.toMatchObject({ kind: "ok" });
  expect(calls).toEqual(["kill", CLEAN]);
  expect(vi.mocked(runExecutable).mock.calls[0]?.[2]?.timeoutMs).toBeGreaterThan(0);
});

test("a listing that fails after opening its session still deletes the conversation", async () => {
  answer(SESSION);
  acp.request.mockImplementationOnce(async () => ({ agentCapabilities: {} }))
    .mockImplementationOnce(async () => ({ sessionId: SESSION, ...selection }))
    .mockImplementation(async () => { throw new Error("worker exited"); });
  await expect(antigravityListModels(installation("1.5.29"), { env: DEFAULT_PROFILE })).rejects.toThrow("Failed to list Antigravity models");
  expect(calls).toEqual(["kill", CLEAN]);
});

test.each([
  { name: "agy before 1.5.19, which has no conversations command,", version: "1.5.18", sessionId: SESSION, env: DEFAULT_PROFILE },
  { name: "a GEMINI_HOME the command cannot select", version: "1.5.29", sessionId: SESSION, env: { GEMINI_HOME: path.resolve("isolated agy profile") } },
  { name: "a session id that is not a native conversation id", version: "1.5.29", sessionId: "--older-than=0s", env: DEFAULT_PROFILE },
])("$name keeps the conversation", async ({ version, sessionId, env }) => {
  answer(sessionId);
  await expect(antigravityListModels(installation(version), { env })).resolves.toMatchObject({ kind: "ok" });
  expect(calls).toEqual(["kill"]);
});

test.each([
  ["exits non-zero", async () => ({ ok: false, stdout: "", stderr: "Error: conversation not found", exitCode: 1 })],
  ["cannot start", async () => { throw new Error("spawn EACCES"); }],
])("a cleanup that %s keeps the catalog", async (_case, result) => {
  vi.mocked(runExecutable).mockImplementationOnce(result);
  answer(SESSION);
  const listed = await antigravityListModels(installation("1.5.19"), { env: DEFAULT_PROFILE });
  expect(listed.kind).toBe("ok");
  expect(listed.kind === "ok" && listed.models.length > 0).toBe(true);
});

test("a listing past its deadline does not start a cleanup", async () => {
  answer(SESSION, async () => { await delay(200); return {}; });
  await expect(antigravityListModels(installation("1.5.19"), { env: DEFAULT_PROFILE, timeoutMs: 50 })).rejects.toThrow("Failed to list Antigravity models");
  await delay(250);
  expect(calls).toEqual(["kill"]);
});

/** Lists with the wall clock frozen where it still reads time left, as when the timer fires a tick early. */
async function listAtFrozenClock(timeoutMs: number): Promise<"ok" | "failed"> {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const listed = await antigravityListModels(installation("1.5.29"), { env: DEFAULT_PROFILE, timeoutMs });
    return listed.kind === "ok" ? "ok" : "failed";
  } catch { return "failed"; }
  finally { clock.mockRestore(); }
}

test.each([
  { outcome: "answered", fail: false, expected: "ok" },
  { outcome: "failed", fail: true, expected: "failed" },
])("a listing that $outcome keeps the conversation when its deadline fires while the ACP tree is still exiting", async ({ fail, expected }) => {
  const exit = Promise.withResolvers<unknown>();
  tree.exit = exit.promise;
  answer(SESSION);
  if (fail) {
    acp.request.mockImplementationOnce(async () => ({ agentCapabilities: {} }))
      .mockImplementationOnce(async () => ({ sessionId: SESSION, ...selection }))
      .mockImplementation(async () => { throw new Error("worker exited"); });
  }
  await expect(listAtFrozenClock(50)).resolves.toBe(expected);
  exit.resolve(0);
  await delay(0);
  expect(calls).toEqual(["kill"]);
});

test("a cleanup that hangs is stopped at the deadline and never holds the catalog", async () => {
  const held = Promise.withResolvers<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null }>();
  const seen: { signal: AbortSignal | undefined } = { signal: undefined };
  vi.mocked(runExecutable).mockImplementationOnce(async (_command, args, options) => {
    calls.push(args.join(" "));
    seen.signal = options?.signal;
    return held.promise;
  });
  answer(SESSION);
  const listed = await antigravityListModels(installation("1.5.29"), { env: DEFAULT_PROFILE, timeoutMs: 100 });
  expect(listed.kind).toBe("ok");
  expect(calls).toEqual(["kill", CLEAN]);
  expect(seen.signal?.aborted).toBe(true);
  held.resolve({ ok: false, stdout: "", stderr: "", exitCode: null });
});
