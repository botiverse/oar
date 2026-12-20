/* oxlint-disable max-statements, import/max-dependencies -- Live Antigravity approval checks, end to end. */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { antigravityRuntime, awaitTurnEnd, eventsOf, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { startAntigravityAimock, type AcpAimockEnv } from "../harness/aimock-acp.js";

const antigravityInstallation = antigravityRuntime.installation;
const antigravitySession = antigravityRuntime.session;

interface Fixture { readonly marker: string; readonly cwd: string; readonly provider: AcpAimockEnv; readonly stop: () => Promise<void> }

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "oar-antigravity-approvals-"));
  const marker = path.join(root, "probe-marker");
  let calls = 0;
  const provider = await startAntigravityAimock((mock) => {
    mock.on({ predicate: () => true }, (request) => {
      const messages = JSON.stringify(request.messages);
      if (messages.includes("conversation title generator")) { return { content: "Title" }; }
      calls += 1;
      if (calls === 1) {
        const args = { CommandLine: `touch ${marker}`, WaitMsBeforeAsync: 10_000, toolSummary: "probe escalation" };
        return { finishReason: "stop", toolCalls: [{ id: "probe-call", name: "run_command", arguments: JSON.stringify(args) }] };
      }
      return { content: "done" };
    });
  });
  const cwd = provider.env.HOME;
  if (cwd === undefined) { throw new Error("Antigravity fixture returned no HOME"); }
  return {
    marker,
    cwd,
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

describe.skipIf(process.env.OAR_TEST !== "antigravity-aimock")("antigravity SessionOptions.approvals", () => {
  test("host mode holds session/request_permission and allow_once runs the command", async () => {
    const f = await fixture();
    const installation = await antigravityInstallation();
    if (installation.kind !== "available") { throw new Error("Antigravity unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await antigravitySession(installation, { cwd: f.cwd, env: f.provider.env, approvals: "host" });
      expect("answerApproval" in session).toBe(true);
      const prompt = await session.prompt("run a command");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(approvalOf("session/request_permission", pending.native)).toMatchObject({
        action: { title: `touch ${f.marker}`, toolCallId: "probe-call" },
        options: [
          { optionId: "allow", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
      expect(await session.answerApproval?.(pending.requestId, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      expect(answeredOption(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "allow" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(existsSync(f.marker)).toBe(true);
      expect(permissionAnswered(session, pending.requestId)).toBe(true);
    } finally {
      await session?.dispose();
      await f.stop();
    }
  }, 120_000);

  test("host mode reject sends deny, completes the turn and does not run the command", async () => {
    const f = await fixture();
    const installation = await antigravityInstallation();
    if (installation.kind !== "available") { throw new Error("Antigravity unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await antigravitySession(installation, { cwd: f.cwd, env: f.provider.env, approvals: "host" });
      const prompt = await session.prompt("run a command");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(await session.answerApproval?.(pending.requestId, { kind: "reject" })).toMatchObject({ kind: "answered" });
      expect(answeredOption(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "deny" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(existsSync(f.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await f.stop();
    }
  }, 120_000);

  test("decline mode answers deny without answerApproval and does not run the command", async () => {
    const f = await fixture();
    const installation = await antigravityInstallation();
    if (installation.kind !== "available") { throw new Error("Antigravity unavailable"); }
    let session: Session | undefined = undefined;
    try {
      session = await antigravitySession(installation, { cwd: f.cwd, env: f.provider.env, approvals: "decline" });
      expect("answerApproval" in session).toBe(false);
      const prompt = await session.prompt("run a command");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp" && record.body.kind === "native" && record.body.type === "session/request_permission");
      expect(request).toBeDefined();
      const requestId = request?.kind === "request" ? request.id : "";
      expect(answeredOption(session, requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "deny" } } });
      expect(existsSync(f.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await f.stop();
    }
  }, 120_000);
});
