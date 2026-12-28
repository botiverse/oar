/* oxlint-disable import/max-dependencies -- Exercises real codex app-server sessions with scripted model turns. */
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { codexRuntime, eventsOf, type RawEvent } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startCodexAimock } from "../harness/aimock.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";

const codexInstallation = codexRuntime.installation;
const codexSession = codexRuntime.session;
const expectedSandbox = process.platform === "win32" ? "readOnly" : "workspaceWrite";

function openNative(records: readonly RawEvent[], method: "thread/start"): Record<string, unknown> | null {
  for (const record of records) {
    if (record.kind === "frame" && record.body.type === method) {
      return asRecord(record.body.native);
    }
  }
  return null;
}

function approvalEvents(records: readonly RawEvent[]): string[] {
  return records.flatMap((record) => eventsOf(record)).map((event) => event.kind).filter((kind) => kind === "app_request" || kind === "app_answered");
}

function pendingApproval(records: readonly RawEvent[]): { readonly requestId: string; readonly type: string } | undefined {
  const request = records.find((record) => record.kind === "request" && record.direction === "toApp");
  if (request?.kind !== "request" || request.body.kind !== "native") { return undefined; }
  return { requestId: request.id, type: request.body.type };
}

async function startEscalationAimock(directory: string): Promise<{ readonly target: string; readonly stop: () => Promise<void>; readonly env: Readonly<Record<string, string>> }> {
  const target = path.join(directory, "approval-target");
  let calls = 0;
  const env = await startCodexAimock((mock) => {
    mock.on({ predicate: () => { calls += 1; return calls === 1; } }, {
      toolCalls: [{
        name: "exec_command",
        arguments: JSON.stringify({
          cmd: "echo approved > approval-target",
          sandbox_permissions: "require_escalated",
          justification: "test codex host approval",
        }),
      }],
    });
    mock.onMessage(/[\s\S]*/u, { content: "done" });
  });
  const aimockEnv = env.env;
  if (aimockEnv === undefined) { throw new Error("startCodexAimock returned no env"); }
  return { target, stop: async () => { await env.stop(); }, env: aimockEnv };
}

describe.skipIf(process.env.OAR_TEST !== "codex-aimock")("codex SessionOptions.approvals", () => {
  test("host mode opens non-bypass, holds the approval, and allow_once runs the command", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-approvals-allow-"));
    const fixture = await startEscalationAimock(directory);
    const installation = await codexInstallation();
    expectAvailable(installation, "codex");
    try {
      const session = await codexSession(installation, { cwd: directory, env: fixture.env, approvals: "host" });
      try {
        expect(openNative(session.records(), "thread/start")).toMatchObject({
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: expectedSandbox },
        });
        const prompt = await session.prompt("write the file");
        await expect.poll(() => pendingApproval(session.records()), { timeout: 30_000 }).toBeDefined();
        const pending = pendingApproval(session.records());
        expect(pending).toBeDefined();
        const request = session.records().find((record) => record.kind === "request" && record.direction === "toApp");
        const native = request?.kind === "request" && request.body.kind === "native" ? request.body.native : null;
        expect(approvalOf("item/commandExecution/requestApproval", native)?.action.toolCallId).toBeDefined();
        expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: pending?.requestId, type: "item/commandExecution/requestApproval" }]);
        expect("answerApproval" in session).toBe(true);
        // Replacing the displayed menu cannot introduce a new native decision.
        if (typeof native !== "object" || native === null) { throw new Error("missing command approval"); }
        Object.assign(native, { availableDecisions: ["display-only"] });
        expect(await session.answerApproval?.(pending?.requestId ?? "", { kind: "option", optionId: "display-only" }))
          .toMatchObject({ kind: "rejected", code: "unsupported" });
        expect(existsSync(fixture.target)).toBe(false);
        expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: pending?.requestId }]);
        expect(await session.answerApproval?.(pending?.requestId ?? "", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
        expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
        expect(existsSync(fixture.target)).toBe(true);
        expect(approvalEvents(session.records())).toEqual(["app_request", "app_answered"]);
      } finally {
        await session.dispose();
      }
    } finally {
      await fixture.stop();
      await removeFixtureDirectory(directory, "codex-approvals-allow");
    }
  }, 120_000);

  test("host mode reject declines the command and completes the turn without running it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-approvals-reject-"));
    const fixture = await startEscalationAimock(directory);
    const installation = await codexInstallation();
    expectAvailable(installation, "codex");
    try {
      const session = await codexSession(installation, { cwd: directory, env: fixture.env, approvals: "host" });
      try {
        const prompt = await session.prompt("write the file");
        await expect.poll(() => pendingApproval(session.records()), { timeout: 30_000 }).toBeDefined();
        const pending = pendingApproval(session.records());
        const decision: { kind: "reject" | "allow_once" } = { kind: "reject" };
        const submitted = session.answerApproval?.(pending?.requestId ?? "", decision);
        decision.kind = "allow_once";
        expect(await submitted).toMatchObject({ kind: "answered" });
        expect(await awaitTurnEnd(session, prompt.request.seq)).toMatchObject({ kind: "completed" });
        expect(existsSync(fixture.target)).toBe(false);
        const answer = session.records().find((record) => record.kind === "response" && record.requestId === pending?.requestId);
        expect(answer?.kind === "response" ? answer.body : undefined).toMatchObject({ kind: "answered", native: { result: { decision: "decline" } } });
      } finally {
        await session.dispose();
      }
    } finally {
      await fixture.stop();
      await removeFixtureDirectory(directory, "codex-approvals-reject");
    }
  }, 120_000);

  test("decline mode answers immediately without exposing answerApproval", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-approvals-decline-"));
    const fixture = await startEscalationAimock(directory);
    const installation = await codexInstallation();
    expectAvailable(installation, "codex");
    try {
      const session = await codexSession(installation, { cwd: directory, env: fixture.env, approvals: "decline" });
      try {
        expect("answerApproval" in session).toBe(false);
        expect(openNative(session.records(), "thread/start")).toMatchObject({
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: expectedSandbox },
        });
        const prompt = await session.prompt("write the file");
        const turn = await awaitTurnEnd(session, prompt.request.seq);
        expect(turn).toMatchObject({ kind: "completed" });
        expect(existsSync(fixture.target)).toBe(false);
        expect(approvalEvents(session.records())).toEqual(["app_request", "app_answered"]);
      } finally {
        await session.dispose();
      }
    } finally {
      await fixture.stop();
      await removeFixtureDirectory(directory, "codex-approvals-decline");
    }
  }, 120_000);
});
