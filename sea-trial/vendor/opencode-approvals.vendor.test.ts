/* oxlint-disable max-statements, import/max-dependencies -- Live OpenCode approval checks, end to end. */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { awaitTurnEnd, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { opencodeRuntime } from "../../packages/oar/src/runtimes/opencode/index.js";
import { startOpencodeGitFixture } from "../harness/aimock-acp.js";
import { isOpencodeV2Aimock } from "./support/opencode-version.js";

const v2 = await isOpencodeV2Aimock();

const hasToolResult = (request: unknown): boolean => {
  const messages: unknown = asRecord(request)?.messages;
  return Array.isArray(messages) && messages.some((message) => asRecord(message)?.role === "tool");
};
const asked = (request: unknown): boolean => JSON.stringify(asRecord(request)?.messages ?? "").includes("APPROVAL_NOW");

async function fixture(): Promise<{ readonly cwd: string; readonly marker: string; readonly start: (approvals: "host" | "decline") => Promise<Session>; readonly stop: () => Promise<void> }> {
  const env = await startOpencodeGitFixture((mock) => {
    mock.on({ predicate: (request) => !hasToolResult(request) && asked(request) }, {
      toolCalls: [{ id: "approval-call", name: "bash", arguments: JSON.stringify({ command: "echo granted > approval-marker", description: "approval fixture" }) }],
    });
    mock.on({ predicate: () => true }, { content: "approval completed" });
  }, { permission: { bash: "ask" } });
  return {
    cwd: env.cwd,
    marker: path.join(env.cwd, "approval-marker"),
    start: async (approvals) => {
      const installation = await opencodeRuntime.installation();
      if (installation.kind !== "available") { throw new Error("OpenCode unavailable"); }
      return opencodeRuntime.session(installation, { cwd: env.cwd, env: env.env, approvals });
    },
    stop: async () => { await env.stop(); },
  };
}

interface PendingPermission { readonly requestId: string; readonly native: unknown }
function pendingPermission(records: readonly RawEvent[]): PendingPermission | undefined {
  const pending = viewOf(records).pendingRequests.find((request) => request.type === "session/request_permission");
  if (pending === undefined) { return undefined; }
  const record = records.find((entry) => entry.kind === "request" && entry.direction === "toApp" && entry.id === pending.requestId);
  return { requestId: pending.requestId, native: record?.kind === "request" && record.body.kind === "native" ? record.body.native : undefined };
}
function answered(session: Session, requestId: string): unknown {
  const record = session.records().find((entry) => entry.kind === "response" && entry.requestId === requestId);
  return record?.kind === "response" ? record.body : undefined;
}

describe.skipIf(process.env.OAR_TEST !== "opencode-aimock" || v2)("opencode SessionOptions.approvals", () => {
  test("host mode holds session/request_permission and allow_once runs the command", async () => {
    const value = await fixture();
    let session: Session | undefined = undefined;
    try {
      session = await value.start("host");
      expect("answerApproval" in session).toBe(true);
      const prompt = await session.prompt("APPROVAL_NOW");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(approvalOf("session/request_permission", pending.native)?.options).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "allow_once" }),
        expect.objectContaining({ kind: "reject_once" }),
      ]));
      expect(existsSync(value.marker)).toBe(false);
      expect(await session.answerApproval?.(pending.requestId, { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      expect(answered(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(existsSync(value.marker)).toBe(true);
    } finally {
      await session?.dispose();
      await value.stop();
    }
  }, 120_000);

  test("host mode reject selects the refusal option and does not run the command", async () => {
    const value = await fixture();
    let session: Session | undefined = undefined;
    try {
      session = await value.start("host");
      const prompt = await session.prompt("APPROVAL_NOW");
      await expect.poll(() => pendingPermission(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingPermission(session.records());
      if (pending === undefined) { throw new Error("No pending permission request"); }
      expect(await session.answerApproval?.(pending.requestId, { kind: "reject" })).toMatchObject({ kind: "answered" });
      expect(answered(session, pending.requestId)).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected" } } });
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      expect(existsSync(value.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await value.stop();
    }
  }, 120_000);

  test("decline answers the request without answerApproval and does not run the command", async () => {
    const value = await fixture();
    let session: Session | undefined = undefined;
    try {
      session = await value.start("decline");
      expect("answerApproval" in session).toBe(false);
      const prompt = await session.prompt("APPROVAL_NOW");
      expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
      const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp"
        && record.body.kind === "native" && record.body.type === "session/request_permission");
      expect(request).toBeDefined();
      expect(answered(session, request?.kind === "request" ? request.id : "")).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected" } } });
      expect(existsSync(value.marker)).toBe(false);
    } finally {
      await session?.dispose();
      await value.stop();
    }
  }, 120_000);
});
