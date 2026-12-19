/* oxlint-disable eslint/max-statements -- Lifecycle regression tests verify multi-step stream and answerApproval invariants end to end. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { createRoutedAcpClientApp, type RequestPermissionRequest } from "../../packages/oar/src/shared/acp/client-app.js";
import { acpSession, createAcpSessionState } from "../../packages/oar/src/shared/acp/session.js";
import { createSessionKernel } from "../../packages/oar/src/shared/session-kernel.js";
import relayAcpOutput from "../fixtures/acp-output-relay.js";

function cancelsFor(records: ReturnType<ReturnType<typeof createSessionKernel>["records"]>, requestId: string) {
  return records.filter(record =>
    record.kind === "frame"
    && record.body.type === "$/cancel_request"
    && record.body.events.some(event => event.kind === "app_request_cancelled" && event.requestId === requestId),
  );
}

function hostState() {
  return createAcpSessionState(
    { args: [], capabilities: { queue: { durable: false }, attribution: "nested" } },
    { cwd: process.cwd(), approvals: "host" },
    process.env,
  );
}

function inMemoryStream(): {
  readonly stream: Parameters<ReturnType<typeof createRoutedAcpClientApp>["connect"]>[0];
  readonly push: (message: Record<string, unknown>) => void;
  readonly close: () => void;
} {
  let controller: ReadableStreamDefaultController<Record<string, unknown>> | undefined = undefined;
  const readable = new ReadableStream<Record<string, unknown>>({ start(next) { controller = next; } });
  const writable = new WritableStream();
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion -- Direct in-memory JSON-RPC Stream for ClientApp.connect's stream overload.
  return { stream: { writable, readable } as unknown as Parameters<ReturnType<typeof createRoutedAcpClientApp>["connect"]>[0], push: (message) => { controller?.enqueue(message); }, close: () => { controller?.close(); } };
}

test("pre-aborted ACP permission requests still record cancellation and clear pendingRequests", async () => {
  const state = hostState();
  const kernel = createSessionKernel("s-routed");
  kernel.opened({ requested: "auto", placement: "shared" });
  const approvals = state.approvalState.bind(kernel);
  state.recorder.bind(kernel);

  const releaseTarget = Promise.withResolvers<void>();
  const targetEntered = Promise.withResolvers<void>();
  const app = createRoutedAcpClientApp({
    target: async () => {
      targetEntered.resolve();
      await releaseTarget.promise;
      return { terminal: state.terminalHost, hooks: state.hooks, active: () => true };
    },
    update: () => {},
    extension: () => {},
    extensionNotifications: [],
  });

  const { stream, push, close } = inMemoryStream();
  const connection = app.connect(stream);
  try {
    push({
      jsonrpc: "2.0", id: 77, method: "session/request_permission",
      params: { sessionId: "s-routed", toolCall: { toolCallId: "tc-77", title: "Run", kind: "execute" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] },
    });
    await targetEntered.promise;
    push({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 77 } });
    await delay(20);
    releaseTarget.resolve();

    await expect.poll(() => cancelsFor(kernel.records(), "77").length).toBe(1);
    expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
    await expect(approvals.answer("77", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", requestId: "77", code: "already_resolved" });
  } finally {
    close();
    connection.close();
  }
});

test("pre-bind withdrawn approvals keep already_resolved state and deduplicate withdrawals", async () => {
  const state = hostState();
  const native: RequestPermissionRequest = {
    sessionId: "s",
    toolCall: { toolCallId: "call", title: "run", kind: "execute" },
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
  };
  state.hooks.requested("pre-1", "session/request_permission", native);
  const waiting = state.approvalState.request("pre-1", native);
  state.approvalState.withdraw("pre-1", native);
  state.approvalState.withdraw("pre-1", native);
  await expect(waiting).resolves.toEqual({ outcome: { outcome: "cancelled" } });

  state.hooks.requested("pre-2", "session/request_permission", native);
  state.approvalState.withdraw("pre-2", native);
  state.approvalState.withdraw("pre-2", native);

  const kernel = createSessionKernel("s");
  kernel.opened({ requested: "auto", placement: "isolated" });
  const approvals = state.approvalState.bind(kernel);
  state.recorder.bind(kernel);

  expect(cancelsFor(kernel.records(), "pre-1")).toHaveLength(1);
  expect(cancelsFor(kernel.records(), "pre-2")).toHaveLength(1);
  expect(viewOf(kernel.records()).pendingRequests).toEqual([]);
  await expect(approvals.answer("pre-1", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", requestId: "pre-1", code: "already_resolved" });
  await expect(approvals.answer("pre-2", { kind: "allow_once" })).resolves.toMatchObject({ kind: "rejected", requestId: "pre-2", code: "already_resolved" });
});

test("answerApproval waits for runtime.exited in the runtime.closed EOF window", async () => {
  await relayAcpOutput();
  const dir = mkdtempSync(path.join(os.tmpdir(), "oar-approval-eof-"));
  const releaseFile = path.join(dir, "release");
  const sharedAgent = path.resolve(import.meta.dirname, "../fixtures/fake-acp-shared.mjs");
  const open = acpSession({ args: [sharedAgent], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open(
    { kind: "available", via: "executable", command: process.execPath },
    { cwd: process.cwd(), approvals: "host", env: { FAKE_ACP_EOF_RELEASE: releaseFile } },
  );
  try {
    await session.prompt("permission-eof-hook");
    await expect.poll(() => session.records().some(record =>
      record.kind === "frame"
      && record.body.type === "$/cancel_request"
      && record.body.events.some(event => event.kind === "app_request_cancelled"),
    ), { timeout: 10_000 }).toBe(true);
    const requestRecord = session.records().find(record => record.kind === "request" && record.direction === "toApp");
    expect(requestRecord?.kind).toBe("request");
    const requestId = requestRecord?.kind === "request" ? requestRecord.id : "";
    expect(session.records().some(record => record.kind === "response" && record.body.kind === "exited")).toBe(false);

    const answerPromise = session.answerApproval?.(requestId, { kind: "allow_once" });
    const queuePromise = session.queue("after-eof");
    writeFileSync(releaseFile, "go");

    const [answer, queued] = await Promise.all([answerPromise, queuePromise]);
    expect(answer).toMatchObject({ kind: "rejected", requestId, code: "runtime_exited" });
    expect(queued.response.body).toMatchObject({ kind: "rejected", code: "runtime_exited" });
  } finally {
    writeFileSync(releaseFile, "go");
    await session.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
