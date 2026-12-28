/* oxlint-disable eslint/max-statements, eslint/max-lines-per-function, eslint/max-lines -- Each case exercises one native control path, ordering rule, scrubber or lifecycle boundary. */
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { ControlResult, RawEvent, Session } from "../../packages/oar/src/contracts/session.js";
import { claudeSession } from "../../packages/oar/src/runtimes/claude/session.js";
import { experimentalClaudeNative, type ClaudeNativeSession } from "../../packages/oar/src/runtimes/claude/index.js";
import { asRecord, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { scriptedRuntime } from "../../packages/oar/src/testing/index.js";
import { fakeLineProcess, type FakeLineProcess } from "../fixtures/fake-line-process.js";

const spawnLineProcess = vi.hoisted(() => vi.fn<() => FakeLineProcess>());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));

const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.352" } as const;

afterEach(() => { spawnLineProcess.mockReset(); });

interface WireRequest {
  readonly requestId: string;
  readonly request: JsonRecord;
}

function parseControlRequest(text: string): WireRequest | null {
  const message = asRecord(JSON.parse(text));
  if (message?.type !== "control_request" || typeof message.request_id !== "string") { return null; }
  const request = asRecord(message.request);
  return request === null ? null : { requestId: message.request_id, request };
}

function success(requestId: string, response: unknown): string {
  return `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })}\n`;
}

function failure(requestId: string, error: string, errorCode: string): string {
  return `${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error, error_code: errorCode } })}\n`;
}

function settingsPayload(): JsonRecord {
  return {
    effective: {
      model: "claude-sonnet",
      env: { SETTINGS_ENV_SECRET: "settings-env-secret-1" },
      envHelper: "echo env-helper-secret-4",
      apiKeyHelper: "echo api-key-helper-secret-5",
      otelHeadersHelper: "echo otel-headers-secret-6",
      awsAuthRefresh: "echo aws-refresh-secret-7",
      awsCredentialExport: "echo aws-export-secret-8",
      gcpAuthRefresh: "echo gcp-refresh-secret-9",
      proxyAuthHelper: "echo proxy-auth-secret-10",
      proxyAuthHelperConfig: { token: "proxy-auth-config-secret-11" },
      mcpServers: {
        s1: {
          type: "http",
          url: "https://example.invalid",
          headers: { Authorization: "Bearer mcp-headers-secret-12" },
          httpHeaders: { "X-Api-Key": "mcp-http-headers-secret-13" },
          headersHelper: "echo headers-helper-secret-14",
          customHeadersHelper: "echo custom-headers-helper-secret-15",
          oauth: {
            clientSecret: "oauth-client-secret-16",
            clientSecretHelper: "echo oauth-client-secret-helper-17",
          },
        },
      },
    },
    sources: [
      {
        source: "userSettings",
        settings: {
          env: { SOURCE_ENV_SECRET: "source-env-secret-2" },
          apiKeyHelper: "echo source-api-key-secret-18",
          nested: {
            env: { NESTED_ENV_SECRET: "nested-env-secret-3" },
            headers: { Authorization: "Bearer nested-headers-secret-19" },
            clientSecret: "nested-client-secret-20",
          },
          permissions: { allow: ["Bash"] },
        },
      },
    ],
    applied: { model: "claude-sonnet", effort: "low" },
  };
}

async function openSession(fake: FakeLineProcess, env?: Record<string, string>): Promise<Session> {
  spawnLineProcess.mockReturnValue(fake);
  const session = await claudeSession(installation, { cwd: "/work", ...(env === undefined ? {} : { env }) });
  onTestFinished(async () => { await session.dispose(); });
  return session;
}

function nativeFor(session: Session): ClaudeNativeSession {
  const native = experimentalClaudeNative(session);
  if (native === null) { throw new Error("expected a Claude native channel"); }
  return native;
}

function notDeferred(): void {
  throw new Error("set_model was not deferred");
}

async function rawRequest(native: ClaudeNativeSession, request: unknown): Promise<ControlResult> {
  // oxlint-disable-next-line typescript/unbound-method, typescript/no-unsafe-return -- Runtime validation tests pass values outside the declared request type.
  return await Reflect.apply(native.request, native, ["custom_method", request]);
}

test("experimentalClaudeNative returns null for a non-Claude session", async () => {
  const runtime = scriptedRuntime({ id: "fake", turn: () => {} });
  const runtimeInstallation = await runtime.installation?.();
  expect(runtimeInstallation?.kind).toBe("available");
  if (runtimeInstallation?.kind !== "available") { return; }
  const session = await runtime.session(runtimeInstallation, { cwd: process.cwd() });
  onTestFinished(async () => { await session.dispose(); });
  expect(experimentalClaudeNative(session)).toBeNull();
});

test("experimentalClaudeNative records the request, matching response and later frame in wire order", async () => {
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype !== "custom_ping") { return; }
    const { value } = request.request;
    process.emit(
      `${success(request.requestId, { pong: value })}${JSON.stringify({ type: "system", subtype: "custom_notice" })}\n`,
    );
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const result = await native.request("custom_ping", { value: 7 });

  const wire = parseControlRequest(fake.written[0] ?? "");
  expect(wire?.request).toEqual({ subtype: "custom_ping", value: 7 });
  expect(result.request.id).toBe(wire?.requestId);
  expect(result.request.id).not.toMatch(/^oar-/u);
  expect(result.request.body).toEqual({ kind: "native", type: "custom_ping", native: { value: 7 } });
  expect(result.response.body).toEqual({
    kind: "accepted",
    native: {
      type: "control_response",
      response: { subtype: "success", request_id: wire?.requestId, response: { pong: 7 } },
    },
  });

  const records = session.records();
  const requestIndex = records.findIndex((record) => record.kind === "request" && record.id === result.request.id);
  const responseIndex = records.findIndex((record) => record.kind === "response" && record.requestId === result.request.id);
  const noticeIndex = records.findIndex((record) => record.kind === "frame" && record.body.type === "system/custom_notice");
  expect(requestIndex).toBeGreaterThanOrEqual(0);
  expect(responseIndex).toBeGreaterThan(requestIndex);
  expect(noticeIndex).toBeGreaterThan(responseIndex);
  expect(records.some((record) => record.kind === "frame" && record.body.type === "control_response")).toBe(false);

  const second = await native.request("custom_ping", { value: 8 });
  expect(second.request.id).not.toBe(result.request.id);

  const precedence = await native.request("custom_ping", { subtype: "get_settings", value: 9 });
  expect(parseControlRequest(fake.written.at(-1) ?? "")?.request).toEqual({ subtype: "custom_ping", value: 9 });
  expect(precedence.response.body).toMatchObject({ kind: "accepted" });
});

test("experimentalClaudeNative preserves native errors with session credential redaction", async () => {
  const secret = "sk-native-claude-secret-991";
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype === "custom_error") {
      process.emit(failure(request.requestId, `native refusal ${secret}`, "unsupported_request"));
      return;
    }
    if (request?.request.subtype === "custom_empty_error") {
      process.emit(`${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: request.requestId, error: "", error_code: "unsupported_request" } })}\n`);
    }
  });
  const session = await openSession(fake, { ANTHROPIC_API_KEY: secret });
  const native = nativeFor(session);
  const result = await native.request("custom_error", { token: secret });
  expect(result.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  expect(result.response.body.kind === "rejected" ? result.response.body.reason : "").toContain("native refusal");
  expect(result.response.body.kind === "rejected" ? result.response.body.native : null).toMatchObject({
    response: { request_id: result.request.id, error_code: "unsupported_request" },
  });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(session.records())).not.toContain(secret);

  const empty = await native.request("custom_empty_error");
  expect(empty.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "unsupported_request" });
});

test("experimentalClaudeNative refuses private readback subtypes without writing them", async () => {
  const fake = fakeLineProcess();
  const session = await openSession(fake);
  const native = nativeFor(session);
  for (const subtype of ["initialize", "get_status", "get_usage"]) {
    const before = session.records().length;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each subtype checks its own record slice.
    const result = await native.request(subtype, { ignored: true });
    expect(result.request.body).toEqual({ kind: "native", type: subtype, native: { ignored: true } });
    expect(result.response.body).toMatchObject({ kind: "rejected", code: "unsupported" });
    expect(session.records().slice(before).map((record) => record.kind)).toEqual(["request", "response"]);
  }
  expect(fake.written).toHaveLength(0);
});

test("experimentalClaudeNative scrubs settings environment maps in records, rawEvents and the returned result", async () => {
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype === "get_settings") { process.emit(success(request.requestId, settingsPayload())); }
  });
  const session = await openSession(fake);
  const observed: RawEvent[] = [];
  const unsubscribe = session.rawEvents((record) => { observed.push(record); });
  const native = nativeFor(session);
  const result = await native.request("get_settings");

  expect(result.response.body.kind).toBe("accepted");
  if (result.response.body.kind !== "accepted") { return; }
  const response = asRecord(asRecord(result.response.body.native)?.response);
  const payload = asRecord(response?.response);
  const effective = asRecord(payload?.effective);
  expect(effective?.env).toBe("[redacted]");
  expect(effective?.envHelper).toBe("[redacted]");
  expect(effective?.apiKeyHelper).toBe("[redacted]");
  expect(effective?.otelHeadersHelper).toBe("[redacted]");
  expect(effective?.awsAuthRefresh).toBe("[redacted]");
  expect(effective?.awsCredentialExport).toBe("[redacted]");
  expect(effective?.gcpAuthRefresh).toBe("[redacted]");
  expect(effective?.proxyAuthHelper).toBe("[redacted]");
  expect(effective?.proxyAuthHelperConfig).toBe("[redacted]");
  const mcpServer = asRecord(asRecord(effective?.mcpServers)?.s1);
  expect(mcpServer?.headers).toBe("[redacted]");
  expect(mcpServer?.httpHeaders).toBe("[redacted]");
  expect(mcpServer?.headersHelper).toBe("[redacted]");
  expect(mcpServer?.customHeadersHelper).toBe("[redacted]");
  expect(asRecord(mcpServer?.oauth)?.clientSecret).toBe("[redacted]");
  expect(asRecord(mcpServer?.oauth)?.clientSecretHelper).toBe("[redacted]");
  const source = asRecord(Array.isArray(payload?.sources) ? payload.sources[0] : undefined);
  expect(asRecord(source?.settings)?.env).toBe("[redacted]");
  expect(asRecord(source?.settings)?.apiKeyHelper).toBe("[redacted]");
  expect(asRecord(asRecord(source?.settings)?.nested)?.env).toBe("[redacted]");
  expect(asRecord(asRecord(source?.settings)?.nested)?.headers).toBe("[redacted]");
  expect(asRecord(asRecord(source?.settings)?.nested)?.clientSecret).toBe("[redacted]");
  expect(asRecord(asRecord(source?.settings)?.permissions)?.allow).toEqual(["Bash"]);
  expect(asRecord(payload?.applied)?.model).toBe("claude-sonnet");

  const secretValues = [
    "settings-env-secret-1",
    "source-env-secret-2",
    "nested-env-secret-3",
    "env-helper-secret-4",
    "api-key-helper-secret-5",
    "otel-headers-secret-6",
    "aws-refresh-secret-7",
    "aws-export-secret-8",
    "gcp-refresh-secret-9",
    "proxy-auth-secret-10",
    "proxy-auth-config-secret-11",
    "mcp-headers-secret-12",
    "mcp-http-headers-secret-13",
    "headers-helper-secret-14",
    "custom-headers-helper-secret-15",
    "oauth-client-secret-16",
    "oauth-client-secret-helper-17",
    "source-api-key-secret-18",
    "nested-headers-secret-19",
    "nested-client-secret-20",
  ];
  for (const secret of secretValues) {
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(session.records())).not.toContain(secret);
    expect(JSON.stringify(observed)).not.toContain(secret);
  }
  const record = session.records().find((entry) => entry.kind === "response" && entry.requestId === result.request.id);
  expect(record?.kind === "response" ? record.body : null).toEqual(result.response.body);
  expect(record).toBeDefined();
  expect(session.records().some((entry) => entry.kind === "frame" && entry.body.type === "control_response")).toBe(false);

  fake.emit(success(result.request.id, settingsPayload()));
  await expect.poll(() => session.records().some((entry) => entry.kind === "frame" && entry.body.type === "control_response")).toBe(true);
  const duplicate = session.records().find((entry) => entry.kind === "frame" && entry.body.type === "control_response");
  const duplicateNative = duplicate?.kind === "frame" ? asRecord(duplicate.body.native) : null;
  const duplicateResponse = asRecord(duplicateNative?.response);
  const duplicatePayload = asRecord(duplicateResponse?.response);
  expect(asRecord(duplicatePayload?.effective)?.env).toBe("[redacted]");
  for (const secret of secretValues) {
    expect(JSON.stringify(session.records())).not.toContain(secret);
    expect(JSON.stringify(observed)).not.toContain(secret);
  }
  unsubscribe();
});

test("experimentalClaudeNative validates subtype, request object and timeout before recording", async () => {
  const fake = fakeLineProcess();
  const session = await openSession(fake);
  const native = nativeFor(session);
  const before = session.records().length;
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await expect(native.request("", {})).rejects.toThrow(/subtype/u);
  await expect(native.request("   ", {})).rejects.toThrow(/subtype/u);
  await expect(rawRequest(native, null)).rejects.toThrow(/plain object/u);
  await expect(rawRequest(native, [])).rejects.toThrow(/plain object/u);
  await expect(rawRequest(native, new Date())).rejects.toThrow(/plain object/u);
  await expect(rawRequest(native, circular)).rejects.toThrow(TypeError);
  await expect(rawRequest(native, { count: 1n })).rejects.toThrow(TypeError);
  await expect(rawRequest(native, { toJSON: () => 42 })).rejects.toThrow(/JSON object/u);
  await expect(native.request("custom_ping", {}, { timeoutMs: 0 })).rejects.toThrow(RangeError);
  expect(session.records()).toHaveLength(before);
  expect(() => JSON.stringify(session.records())).not.toThrow();
  expect(fake.written).toHaveLength(0);
});

test("experimentalClaudeNative isolates retained records and wire frames from caller and observer mutation", async () => {
  const seenWire: JsonRecord[] = [];
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype === "custom_snapshot") {
      seenWire.push(request.request);
      process.emit(success(request.requestId, { ok: true }));
    }
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const unsubscribe = session.rawEvents((record) => {
    if (record.kind === "request" && record.body.kind === "native" && record.body.type === "custom_snapshot") {
      const nativeBody = record.body.native;
      if (nativeBody !== null && typeof nativeBody === "object") {
        Object.assign(nativeBody, { observerTop: true });
        const nested: unknown = Reflect.get(nativeBody, "nested");
        if (nested !== null && typeof nested === "object") {
          Object.assign(nested, { observerField: "observer" });
        }
      }
    }
  });
  const payload = { nested: { callerField: "original", observerField: "original" } };
  const pending = native.request("custom_snapshot", payload);
  payload.nested.callerField = "mutated-by-caller";
  const result = await pending;
  unsubscribe();

  expect(result.response.body).toMatchObject({ kind: "accepted" });
  expect(seenWire).toEqual([{ subtype: "custom_snapshot", nested: { callerField: "original", observerField: "original" } }]);
  const stored = session.records().find((record) => record.kind === "request" && record.id === result.request.id);
  expect(stored?.kind === "request" && stored.body.kind === "native" ? stored.body.native : null).toEqual({
    observerTop: true,
    nested: { callerField: "original", observerField: "observer" },
  });
});

test("experimentalClaudeNative times out as an error without killing the child and records a late reply as a raw frame", async () => {
  let slowId = "";
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype === "custom_slow") { slowId = request.requestId; return; }
    if (request?.request.subtype === "custom_ping") { process.emit(success(request.requestId, { pong: true })); }
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const timedOut = await native.request("custom_slow", {}, { timeoutMs: 20 });
  expect(timedOut.response.body).toMatchObject({ kind: "rejected", code: "error" });
  expect(timedOut.response.body.kind === "rejected" ? timedOut.response.body.reason : "").toContain("timed out");
  expect(slowId).not.toBe("");
  expect(fake.killed()).toBe(false);

  fake.emit(success(slowId, { late: true }));
  await expect.poll(() => session.records().some((record) => record.kind === "frame" && record.body.type === "control_response")).toBe(true);
  const late = session.records().find((record) => record.kind === "frame" && record.body.type === "control_response");
  expect(late?.kind === "frame" ? late.body.native : null).toMatchObject({
    response: { subtype: "success", request_id: slowId, response: { late: true } },
  });
  expect(session.records().filter((record) => record.kind === "response" && record.requestId === slowId)).toHaveLength(1);

  const after = await native.request("custom_ping", {});
  expect(after.response.body).toMatchObject({ kind: "accepted" });
});

test("experimentalClaudeNative scrubs a late get_settings reply after timeout", async () => {
  let settingsId = "";
  const fake = fakeLineProcess((text) => {
    const request = parseControlRequest(text);
    if (request?.request.subtype === "get_settings") { settingsId = request.requestId; }
  });
  const session = await openSession(fake);
  const observed: RawEvent[] = [];
  const unsubscribe = session.rawEvents((record) => { observed.push(record); });
  const native = nativeFor(session);
  const timedOut = await native.request("get_settings", {}, { timeoutMs: 20 });
  expect(timedOut.response.body).toMatchObject({ kind: "rejected", code: "error" });
  expect(settingsId).not.toBe("");

  fake.emit(success(settingsId, settingsPayload()));
  await expect.poll(() => session.records().some((record) => record.kind === "frame" && record.body.type === "control_response")).toBe(true);
  const late = session.records().find((record) => record.kind === "frame" && record.body.type === "control_response");
  const lateNative = late?.kind === "frame" ? asRecord(late.body.native) : null;
  const lateResponse = asRecord(lateNative?.response);
  const latePayload = asRecord(lateResponse?.response);
  expect(asRecord(latePayload?.effective)).toMatchObject({ env: "[redacted]" });
  const serialized = JSON.stringify([session.records(), observed]);
  expect(serialized).not.toContain("settings-env-secret-1");
  expect(serialized).not.toContain("source-env-secret-2");
  expect(serialized).not.toContain("nested-env-secret-3");
  unsubscribe();
});

test("experimentalClaudeNative rejects native calls busy while configure reserves the child", async () => {
  let applied: JsonRecord = { model: "claude-sonnet", effort: "low" };
  let releaseModel: () => void = notDeferred;
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request === null) { return; }
    const respond = (payload: JsonRecord): void => { process.emit(success(request.requestId, payload)); };
    if (request.request.subtype === "get_settings") { respond({ applied }); return; }
    if (request.request.subtype === "set_model") {
      releaseModel = () => {
        applied = { ...applied, model: "claude-opus" };
        respond({ model: "claude-opus" });
      };
      return;
    }
    if (request.request.subtype === "custom_ping") { respond({ pong: true }); }
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const configuring = session.configure?.({ model: "opus" });
  expect(configuring).toBeDefined();
  await expect.poll(() => fake.written.some((text) => text.includes('"subtype":"set_model"'))).toBe(true);

  const refused = await native.request("custom_ping", {});
  expect(refused.response.body).toMatchObject({ kind: "rejected", code: "busy" });
  expect(fake.written.some((text) => text.includes('"subtype":"custom_ping"'))).toBe(false);

  releaseModel();
  expect(await configuring).toMatchObject({ kind: "accepted" });
  const accepted = await native.request("custom_ping", {});
  expect(accepted.response.body).toMatchObject({ kind: "accepted" });
  expect(fake.written.some((text) => text.includes('"subtype":"custom_ping"'))).toBe(true);
});

test("experimentalClaudeNative rejects configure busy until a pending native call settles", async () => {
  let applied: JsonRecord = { model: "claude-sonnet", effort: "low" };
  const releases: (() => void)[] = [];
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request === null) { return; }
    const respond = (payload: JsonRecord): void => { process.emit(success(request.requestId, payload)); };
    if (request.request.subtype === "custom_hold") {
      releases.push(() => { respond({ held: true }); });
      return;
    }
    if (request.request.subtype === "get_settings") { respond({ applied }); return; }
    if (request.request.subtype === "set_model") {
      applied = { ...applied, model: "claude-opus" };
      respond({ model: "claude-opus" });
    }
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const observedConfigures: Promise<ControlResult>[] = [];
  const stop = session.rawEvents((record) => {
    if (record.kind !== "request" || record.body.kind !== "native" || record.body.type !== "custom_hold") { return; }
    const configure = session.configure?.({ model: "opus" });
    if (configure !== undefined) { observedConfigures.push(configure); }
  });
  const pending = native.request("custom_hold", {});
  await expect.poll(() => releases.length).toBe(1);
  expect(observedConfigures).toHaveLength(1);
  const [observedConfigure] = observedConfigures;
  expect(observedConfigure).toBeDefined();
  if (observedConfigure !== undefined) {
    expect(await observedConfigure).toMatchObject({ kind: "rejected", code: "busy" });
  }

  const direct = session.configure?.({ model: "opus" });
  expect(direct).toBeDefined();
  expect(await direct).toMatchObject({ kind: "rejected", code: "busy" });
  const configureWrites = fake.written.filter((text) => {
    const wire = parseControlRequest(text);
    return wire?.request.subtype === "get_settings" || wire?.request.subtype === "set_model";
  });
  expect(configureWrites).toHaveLength(0);

  releases[0]?.();
  const settled = await pending;
  expect(settled.response.body).toMatchObject({ kind: "accepted" });
  const accepted = session.configure?.({ model: "opus" });
  expect(await accepted).toMatchObject({ kind: "accepted" });
  stop();
});

test("experimentalClaudeNative keeps configure busy after a native timeout until the late reply", async () => {
  let applied: JsonRecord = { model: "claude-sonnet", effort: "low" };
  let slowId = "";
  const fake = fakeLineProcess((text, process) => {
    const request = parseControlRequest(text);
    if (request === null) { return; }
    const respond = (payload: JsonRecord): void => { process.emit(success(request.requestId, payload)); };
    if (request.request.subtype === "custom_slow") { slowId = request.requestId; return; }
    if (request.request.subtype === "get_settings") { respond({ applied }); return; }
    if (request.request.subtype === "set_model") {
      applied = { ...applied, model: "claude-opus" };
      respond({ model: "claude-opus" });
    }
  });
  const session = await openSession(fake);
  const native = nativeFor(session);
  const timedOut = await native.request("custom_slow", {}, { timeoutMs: 20 });
  expect(timedOut.response.body).toMatchObject({ kind: "rejected", code: "error" });
  expect(slowId).not.toBe("");

  const blocked = session.configure?.({ model: "opus" });
  expect(blocked).toBeDefined();
  expect(await blocked).toMatchObject({ kind: "rejected", code: "busy" });
  expect(fake.written.filter((text) => {
    const wire = parseControlRequest(text);
    return wire?.request.subtype === "get_settings" || wire?.request.subtype === "set_model";
  })).toHaveLength(0);

  fake.emit(success(slowId, { late: true }));
  await expect.poll(() => session.records().some((record) => record.kind === "frame" && record.body.type === "control_response")).toBe(true);
  const accepted = session.configure?.({ model: "opus" });
  expect(await accepted).toMatchObject({ kind: "accepted" });
});

test("experimentalClaudeNative answers pending requests when the session is disposed", async () => {
  const fake = fakeLineProcess();
  const session = await openSession(fake);
  const native = nativeFor(session);
  const pending = native.request("custom_slow", {});
  await expect.poll(() => fake.written.length).toBe(1);
  await session.dispose();
  const result = await pending;
  expect(result.response.body).toMatchObject({ kind: "rejected", code: "disposed" });
  const after = await native.request("custom_ping", {});
  expect(after.response.body).toMatchObject({ kind: "rejected" });
  expect([ "disposed", "runtime_exited" ]).toContain(after.response.body.kind === "rejected" ? after.response.body.code : "");
});

test("experimentalClaudeNative answers pending requests when the child exits", async () => {
  const fake = fakeLineProcess();
  const session = await openSession(fake);
  const native = nativeFor(session);
  const pending = native.request("custom_slow", {});
  await expect.poll(() => fake.written.length).toBe(1);
  fake.end(1);
  const result = await pending;
  expect(result.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  const after = await native.request("custom_ping", {});
  expect(after.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});
