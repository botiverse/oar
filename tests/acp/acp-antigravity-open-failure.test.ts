/* oxlint-disable import/max-dependencies -- One wire fixture, the Antigravity profile and reader, and the public error classes. */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { expect, test } from "vitest";
import { RequestError } from "../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { ResumeCwdError } from "../../packages/oar/src/index.js";
import { RuntimeFailureError } from "../../packages/oar/src/contracts/runtime-failure-error.js";
import { antigravityAcpProfile } from "../../packages/oar/src/runtimes/antigravity/session.js";
import { antigravityOpenFailure } from "../../packages/oar/src/runtimes/antigravity/open-failure.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const installation = { kind: "available", via: "executable", command: process.execPath } as const;
const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const openWith = (name: string) => acpSession({ ...antigravityAcpProfile, args: [fixture(name)] });
const cwd = realpathSync(process.cwd());
const secret = "agy-open-failure-env-sentinel";
// agy 1.5.29 and 1.5.30 with the session worker killed (experiments/antigravity-worker-exit).
const NEW_EXIT = "Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)";
const RESUME_EXIT = "Failed to start a Antigravity process: initialize: worker exited (code -32603)";
// A worker that was already serving the session when it died.
const SERVING_EXIT = "The Antigravity process serving this session exited unexpectedly";

/** The open's rejection, or null after disposing a session that unexpectedly opened. */
async function rejection(opening: ReturnType<ReturnType<typeof openWith>>): Promise<unknown> {
  try { const session = await opening; await session.dispose(); return null; }
  catch (error) { return error; }
}

async function openFailing(method: string, message: string): Promise<unknown> {
  return rejection(openWith("fake-acp-open-error.mjs")(installation, {
    cwd, ...(method === "session/resume" || method === "session/list" ? { resume: "saved-session" } : {}),
    env: { FAKE_LISTED_CWD: cwd, FAKE_ERROR_METHOD: method, FAKE_ERROR: JSON.stringify({ code: -32_603, message }), TEST_API_KEY: secret },
  }));
}

test.each([
  { method: "session/new", message: NEW_EXIT },
  { method: "session/resume", message: RESUME_EXIT },
  // A worker started by session/resume itself, after the cwd check, dies with the session/new words.
  { method: "session/resume", message: NEW_EXIT },
  // A resume's cwd check: on agy 1.5.29 its session/list starts the worker, so a death usually lands here.
  { method: "session/list", message: RESUME_EXIT },
  ...["session/new", "session/resume", "session/list"].map((method) => ({ method, message: SERVING_EXIT })),
])("a worker that exits during $method is a runtime exit carrying agy's words and the native cause", async ({ method, message }) => {
  const failure = await openFailing(method, message);
  expect(failure).toBeInstanceOf(RuntimeFailureError);
  expect(failure).toMatchObject({ failure: "runtime_exited", reason: message, cause: { method, native: { code: -32_603, message } } });
});

test("the reason is redacted and bounded, and no copy of the secret survives on the error", async () => {
  const failure = await openFailing("session/new", `${NEW_EXIT}; env=${secret}; ${"x".repeat(5000)}`);
  expect(failure).toBeInstanceOf(RuntimeFailureError);
  const reason = failure instanceof RuntimeFailureError ? failure.message : "";
  expect(reason.startsWith(`${NEW_EXIT}; env=[redacted]; xxx`)).toBe(true);
  expect(reason).toHaveLength(1025);
  expect(reason.endsWith("…")).toBe(true);
  for (const output of [inspect(failure, { depth: null }), JSON.stringify(failure), JSON.stringify(failure instanceof Error ? failure.cause : null)]) {
    expect(output).not.toContain(secret);
  }
});

test.each([
  { name: "a different internal error on session/new", method: "session/new", message: "Failed to read session saved-session; retry, or load it with session/load" },
  { name: "worker-exit words on initialize", method: "initialize", message: NEW_EXIT },
  // The startup prefix with a different cause, and another worker exiting on a later line.
  { name: "a startup failure that names another worker", method: "session/new",
    message: "Failed to start a Antigravity process for the session: initialize: invalid configuration\nMCP worker exited before sending capabilities" },
  { name: "the words quoted in a configuration error", method: "session/new",
    message: 'Failed to start a Antigravity process for the session: initialize: invalid value "worker exited (code -32603)"' },
])("$name keeps its native error", async ({ method, message }) => {
  const failure = await openFailing(method, message);
  expect(failure).toBeInstanceOf(RequestError);
  expect(failure).not.toBeInstanceOf(RuntimeFailureError);
});

function rpcError(method: string, code: number, message: string): RequestError {
  const error = new RequestError(code, message);
  Object.defineProperty(error, "cause", { value: { method, native: { code, message } } });
  return error;
}

test.each([
  { name: "another method", error: rpcError("session/load", -32_603, RESUME_EXIT), step: "open" as const },
  { name: "a model switch", error: rpcError("session/new", -32_603, NEW_EXIT), step: "model" as const },
  { name: "another code", error: rpcError("session/new", -32_602, NEW_EXIT), step: "open" as const },
  { name: "no native cause", error: new RequestError(-32_603, NEW_EXIT), step: "open" as const },
  { name: "the words elsewhere in the message", error: rpcError("session/new", -32_603, `upstream said: ${NEW_EXIT}`), step: "open" as const },
  { name: "the serving words on a prompt", error: rpcError("session/prompt", -32_603, SERVING_EXIT), step: "open" as const },
])("the reader leaves $name alone", ({ error, step }) => {
  expect(antigravityOpenFailure(error, step)).toBeNull();
});

test("an unlisted id is refused without load or resume, and without advice to start over", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-agy-unlisted-"));
  const log = path.join(dir, "calls.txt");
  try {
    const failure = await rejection(openWith("fake-acp-missing-resume.mjs")(installation, { cwd, resume: "fake-session", env: {
      FAKE_RESUME_CASE: JSON.stringify({ pages: [{ result: { sessions: [] } }], succeed: true }), FAKE_ACP_CALL_LOG: log,
    } }));
    expect(failure).toBeInstanceOf(ResumeCwdError);
    expect(failure).toMatchObject({ reason: "not_listed", sessionId: "fake-session",
      message: "could not verify the saved directory of session fake-session, so it was not resumed; this runtime resumes a session only in its saved directory" });
    expect(readFileSync(log, "utf8").trim().split("\n").filter((method) => method !== "initialize")).toEqual(["session/list"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
