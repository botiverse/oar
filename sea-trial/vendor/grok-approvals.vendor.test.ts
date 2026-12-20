/* oxlint-disable max-statements, import/max-dependencies -- Live Grok approval checks, end to end. */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { awaitTurnEnd, eventsOf, grokRuntime, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startGrokAimock, type AcpAimockEnv } from "../harness/aimock-acp.js";

const grokInstallation = grokRuntime.installation;
const grokSession = grokRuntime.session;

const hasTools = (request: unknown): boolean => {
  const tools = asRecord(request)?.tools;
  return Array.isArray(tools) && tools.length > 0;
};
const lastRole = (request: unknown): string => {
  const messages: unknown = asRecord(request)?.messages;
  return Array.isArray(messages) ? String(asRecord(messages.at(-1))?.role) : "";
};
const asked = (request: unknown): boolean => {
  const messages: unknown = asRecord(request)?.messages;
  return Array.isArray(messages) && JSON.stringify(asRecord(messages.at(-1))?.content ?? "").includes("RUN_HOOK");
};

async function fixture(): Promise<{ readonly root: string; readonly marker: string; readonly provider: AcpAimockEnv; readonly stop: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), "oar-grok-approvals-"));
  await mkdir(path.join(root, ".git", "hooks"), { recursive: true });
  const provider = await startGrokAimock((mock) => {
    mock.on({ predicate: (request) => !hasTools(request) }, { content: "a title" });
    mock.on({ predicate: (request) => asked(request) && lastRole(request) === "user" }, {
      toolCalls: [{ id: "hook-call", name: "run_terminal_command", arguments: JSON.stringify({ command: "touch .git/hooks/probe-hook", description: "probe protected hook path" }) }],
    });
    mock.on({ predicate: (request) => lastRole(request) === "tool" }, { content: "done" });
    mock.on({ predicate: () => true }, { content: "ok" });
  });
  return {
    root,
    marker: path.join(root, ".git", "hooks", "probe-hook"),
    provider,
    stop: async () => {
      await provider.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

interface PendingPermission { readonly requestId: string; readonly native: unknown }

function pendingPermission(records: readonly RawEvent[]): PendingPermission | undefined {
  const pending = viewOf(records).pendingRequests.find((request) => request.type === "session/request_permission");
  if (pending === undefined) { return undefined; }
  const record = records.find((entry) => entry.kind === "request" && entry.direction === "toApp" && entry.id === pending.requestId);
  return { requestId: pending.requestId, native: record?.kind === "request" && record.body.kind === "native" ? record.body.native : undefined };
}

function answeredOption(session: Session, requestId: string): unknown {
  const record = session.records().find((entry) => entry.kind === "response" && entry.requestId === requestId);
  return record?.kind === "response" ? record.body : undefined;
}

const permissionAnswered = (session: Session, requestId: string): boolean =>
  session.records().flatMap((record) => eventsOf(record)).some((event) => event.kind === "app_answered" && event.requestId === requestId);

describe.skipIf(process.env.OAR_TEST !== "grok-aimock")("grok SessionOptions.approvals", () => {
  test("host mode holds a session/request_permission and allow_once runs the command", async () => {
    const fixtureValue = await fixture();
    const installation = await grokInstallation();
    if (installation.kind !== "available") { throw new Error("Grok unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await grokSession(installation, { cwd: fixtureValue.root, env: fixtureValue.provider.env, approvals: "host" });
      expect("answerApproval" in session).toBe(true);
      const prompt = await session.prompt("RUN_HOOK");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(approvalOf("session/request_permission", pending.native)?.options).toEqual(expect.arrayContaining([
        expect.objectContaining({ optionId: "allow-once", kind: "allow_once" }),
        expect.objectContaining({ optionId: "reject-once", kind: "reject_once" }),
        expect.objectContaining({ optionId: "always-allow", kind: "allow_always" }),
        expect.objectContaining({ optionId: "reject-always", kind: "reject_always" }),
      ]));
      expect(await session.answerApproval?.(pending.requestId, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      expect(answeredOption(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "allow-once" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(existsSync(fixtureValue.marker)).toBe(true);
      expect(permissionAnswered(session, pending.requestId)).toBe(true);
    } finally {
      await session?.dispose();
      await fixtureValue.stop();
    }
  }, 120_000);

  test("host mode reject sends reject-once, aborts the turn and does not run the command", async () => {
    const fixtureValue = await fixture();
    const installation = await grokInstallation();
    if (installation.kind !== "available") { throw new Error("Grok unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await grokSession(installation, { cwd: fixtureValue.root, env: fixtureValue.provider.env, approvals: "host" });
      const prompt = await session.prompt("RUN_HOOK");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(await session.answerApproval?.(pending.requestId, { kind: "reject" })).toMatchObject({ kind: "answered" });
      expect(answeredOption(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject-once" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "aborted" });
      expect(existsSync(fixtureValue.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await fixtureValue.stop();
    }
  }, 120_000);

  test("decline mode answers reject-once without answerApproval and does not run the command", async () => {
    const fixtureValue = await fixture();
    const installation = await grokInstallation();
    if (installation.kind !== "available") { throw new Error("Grok unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await grokSession(installation, { cwd: fixtureValue.root, env: fixtureValue.provider.env, approvals: "decline" });
      expect("answerApproval" in session).toBe(false);
      const prompt = await session.prompt("RUN_HOOK");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "aborted" });
      const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp" && record.body.kind === "native" && record.body.type === "session/request_permission");
      expect(request).toBeDefined();
      const requestId = request?.kind === "request" ? request.id : "";
      expect(answeredOption(session, requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject-once" } } });
      expect(existsSync(fixtureValue.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await fixtureValue.stop();
    }
  }, 120_000);
});
