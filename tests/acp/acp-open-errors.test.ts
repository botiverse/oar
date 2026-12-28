import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { RequestError } from "../../packages/oar/node_modules/@agentclientprotocol/sdk/dist/acp.js";
import { expect, test, vi } from "vitest";
import { RuntimeFailureError } from "../../packages/oar/src/contracts/runtime-failure-error.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { AcpError } from "../../packages/oar/src/shared/acp/errors.js";

const installation = { kind: "available", via: "executable", command: process.execPath } as const;
const session = acpSession({
  args: [fileURLToPath(new URL("../fixtures/fake-acp-open-error.mjs", import.meta.url))],
  capabilities: { queue: { durable: false }, attribution: "nested" },
  configureSession: async ({ request, sessionId }) => { await request("session/set_mode", { sessionId, modeId: "yolo" }); },
});
const secret = "acp-open-error-env-sentinel";

// oxlint-disable-next-line eslint/max-statements -- Exercise each opening boundary and every error surface with known and native-only secrets.
test.each(["initialize", "session/new", "session/load", "session/resume"])("ACP exit during %s includes bounded, redacted native diagnostics", async (method) => {
  const key = "sk-unprovided-native-token-1234567890";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature";
  const environmentSecret = "acp-explicit-session-secret";
  const line = `database is locked; mcp=${secret}; env=${environmentSecret}; key=${key}; jwt=${jwt}\n`;
  const failure: unknown = await session(installation, {
    cwd: process.cwd(),
    ...(method === "session/load" || method === "session/resume" ? { resume: "saved-session" } : {}),
    mcpServers: [{ name: "echo", command: "echo", env: { TOKEN: secret } }],
    env: { FAKE_EXIT_METHOD: method, FAKE_STDERR: `old-output-to-discard${"x".repeat(9000)}\n${line}`, TEST_API_KEY: environmentSecret },
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AcpError);
  expect(failure).toMatchObject({ kind: "process_exited", exitCode: 1, cause: { exitCode: 1, signal: null } });
  expect(failure instanceof Error && failure.message).toContain("exit code 1; signal none");
  expect(failure instanceof Error && failure.message).toContain("database is locked; mcp=[redacted]; env=[redacted]; key=[redacted]; jwt=[redacted]");
  for (const output of [inspect(failure, { depth: null }), JSON.stringify(failure), failure instanceof Error ? JSON.stringify(failure.cause) : ""]) {
    for (const hidden of [secret, environmentSecret, key, jwt, "old-output-to-discard"]) { expect(output).not.toContain(hidden); }
  }
});

test.each([
  { method: "session/new", code: -32_000, failure: "auth" },
  { method: "session/set_model", code: -32_602, failure: "model_unavailable" },
])("ACP $method includes redacted string data in the refusal reason", async ({ method, code, failure }) => {
  const refusal: unknown = await session(installation, {
    cwd: process.cwd(), model: "test-model",
    env: { FAKE_ERROR_METHOD: method, FAKE_ERROR: JSON.stringify({ code, message: "denied", data: `provider detail ${secret}` }), TEST_API_KEY: secret },
  }).catch((error: unknown) => error);
  const data = "provider detail [redacted]";
  expect(refusal).toBeInstanceOf(RuntimeFailureError);
  expect(refusal).toMatchObject({
    failure, reason: `denied: ${data}`, message: `denied: ${data}`,
    cause: { method, native: { code, message: "denied", data } },
  });
  expect(Object.prototype.propertyIsEnumerable.call(refusal, "cause")).toBe(false);
});

test.each(["session/new", "session/resume"])("an unmapped ACP %s error says what the agent put in data.details, redacted", async (method) => {
  const data = { details: `storage write failed: ${secret}` };
  const failure: unknown = await session(installation, {
    cwd: process.cwd(), ...(method === "session/resume" ? { resume: "saved-session" } : {}),
    env: { FAKE_ERROR_METHOD: method, FAKE_ERROR: JSON.stringify({ code: -32_603, message: "Internal error", data }), TEST_API_KEY: secret },
  }).catch((error: unknown) => error);
  const redacted = { details: "storage write failed: [redacted]" };
  expect(failure).toBeInstanceOf(RequestError);
  expect(failure).toMatchObject({
    code: -32_603, message: redacted.details, data: redacted,
    cause: { method, native: { code: -32_603, message: "Internal error", data: redacted } },
  });
  expect(inspect(failure, { depth: null })).not.toContain(secret);
});

// oxlint-disable-next-line eslint/max-statements -- One open, its classification, cause and all diagnostic surfaces.
test.each(["initialize", "session/new", "session/resume", "session/set_mode"])("ACP %s keeps code/data and method while redacting the entire cause chain", async (method) => {
  const failure: unknown = await session(installation, {
    cwd: process.cwd(),
    ...(method === "session/resume" ? { resume: "saved-session" } : {}),
    mcpServers: [{ name: "echo", command: "echo", env: { TOKEN: secret } }],
    env: { FAKE_ERROR_METHOD: method, FAKE_ERROR: JSON.stringify({ code: -32_000, message: `denied ${secret}`, data: { nested: [{ [secret]: secret }], status: 401 } }) },
  }).catch((error: unknown) => error);
  const mapped = method !== "session/set_mode";
  expect(failure).toBeInstanceOf(mapped ? RuntimeFailureError : Error);
  if (mapped) { expect(failure).toMatchObject({ failure: "auth" }); }
  const nativeCause = failure instanceof Error ? failure.cause : undefined;
  expect(nativeCause).toEqual({
    method,
    native: { code: -32_000, message: "denied [redacted]", data: { nested: [{ "[redacted]": "[redacted]" }], status: 401 } },
  });
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON serialization is the boundary under test.
  expect(JSON.parse(JSON.stringify(nativeCause))).toMatchObject({ method, native: { message: "denied [redacted]" } });
  for (const output of [inspect(failure, { depth: null }), JSON.stringify(failure), JSON.stringify(nativeCause)]) {
    expect(output).not.toContain(secret);
  }
});

test.skipIf(process.platform === "win32")("a startup refusal preserves its class and redacted cause when cleanup cannot be verified", async () => {
  const table = await import("../../packages/oar/src/shared/executable/process-table-async.js");
  const read = vi.spyOn(table, "observeProcessTableAsync").mockResolvedValue({ ok: false, source: "ps", elapsedMs: 5001, reason: "timeout", code: "ETIMEDOUT", timeoutMs: 5000 });
  try {
    const failure: unknown = await session(installation, { cwd: process.cwd(),
      env: { FAKE_ERROR_METHOD: "session/new", FAKE_ERROR: JSON.stringify({ code: -32_000, message: `denied ${secret}`, data: { status: 401 } }), TEST_API_KEY: secret },
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeFailureError);
    expect(failure).toMatchObject({ failure: "auth", cause: { method: "session/new", native: { code: -32_000, message: "denied [redacted]", data: { status: 401 } } } });
    expect(failure instanceof Error && failure.message).toContain("Descendant cleanup could not be verified");
    expect(inspect(failure, { depth: null })).not.toContain(secret);
  } finally { read.mockRestore(); }
});

// oxlint-disable-next-line eslint/max-statements -- A refused open must await asynchronous cleanup while allowing the host to run.
test.skipIf(process.platform === "win32")("startup failure cleanup yields and retains the original refusal", async () => {
  const table = await import("../../packages/oar/src/shared/executable/process-table-async.js");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const rejected: unknown[] = [];
  const onRejected = (error: unknown): void => { rejected.push(error); };
  process.on("unhandledRejection", onRejected);
  const read = vi.spyOn(table, "observeProcessTableAsync").mockImplementation(async () => {
    entered.resolve(); await release.promise;
    return { ok: false, source: "ps", elapsedMs: 5001, reason: "timeout", code: "ETIMEDOUT", timeoutMs: 5000 };
  });
  let settled = false;
  const opened = (async (): Promise<unknown> => {
    try { return await session(installation, { cwd: process.cwd(), env: { FAKE_ERROR_METHOD: "session/new", FAKE_ERROR: JSON.stringify({ code: -32_000, message: "denied", data: { status: 401 } }) } }); }
    catch (error) { settled = true; return error; }
  })();
  try {
    await entered.promise;
    await delay(10);
    expect(settled).toBe(false);
    release.resolve();
    expect(await opened).toMatchObject({ failure: "auth", cause: { method: "session/new", native: { code: -32_000, message: "denied", data: { status: 401 } } } });
    expect(rejected).toEqual([]);
  } finally { release.resolve(); await opened; read.mockRestore(); process.off("unhandledRejection", onRejected); }
});
