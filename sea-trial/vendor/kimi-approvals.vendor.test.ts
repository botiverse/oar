/* oxlint-disable max-statements, import/max-dependencies -- Kimi approval policy is verified against the real CLI and aimock provider. */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { awaitTurnEnd, kimiRuntime, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { startKimiAimock } from "../harness/aimock-acp.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

function pendingApproval(records: readonly RawEvent[]): Extract<RawEvent, { kind: "request" }> | undefined {
  return records.findLast((record): record is Extract<RawEvent, { kind: "request" }> =>
    record.kind === "request" && record.direction === "toApp" && record.body.kind === "native" && record.body.type === "session/request_permission");
}

describe.skipIf(process.env.OAR_TEST !== "kimi-aimock")("Kimi SessionOptions.approvals", () => {
  test("host mode overrides default_permission_mode and keeps the host answer control", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-kimi-approvals-host-"));
    const markerAllow = path.join(cwd, "allowed.txt");
    const markerReject = path.join(cwd, "rejected.txt");
    const provider = await startKimiAimock((mock) => {
      mock.on({ predicate: (request) => (request.tools ?? []).length === 0 }, { content: "title" });
      mock.on({ predicate: currentTurnSays(/APPROVE_KIMI/u), hasToolResult: false }, {
        toolCalls: [{ id: "call_allow", name: "Bash", arguments: JSON.stringify({ command: `echo ok > ${JSON.stringify(markerAllow)}` }) }],
      });
      mock.on({ hasToolResult: true, toolCallId: "call_allow" }, { content: "approved" });
      mock.on({ predicate: currentTurnSays(/REJECT_KIMI/u), hasToolResult: false }, {
        toolCalls: [{ id: "call_reject", name: "Bash", arguments: JSON.stringify({ command: `echo ok > ${JSON.stringify(markerReject)}` }) }],
      });
      mock.on({ hasToolResult: true, toolCallId: "call_reject" }, { content: "rejected" });
      mock.on({ predicate: () => true }, { content: "ok" });
    });
    let session: Session | undefined = undefined;
    try {
      const home = provider.env.KIMI_CODE_HOME;
      expect(home).toBeDefined();
      await writeFile(path.join(home ?? cwd, "config.toml"), 'default_permission_mode = "yolo"\n');
      const installation = await kimiRuntime.installation();
      expectAvailable(installation, "Kimi");
      session = await kimiRuntime.session(installation, { cwd, env: provider.env, approvals: "host" });
      expect("answerApproval" in session).toBe(true);
      const prompt = await promptTurn(session, "APPROVE_KIMI");
      await expect.poll(() => pendingApproval(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pendingAllow = pendingApproval(session.records());
      expect(pendingAllow?.kind === "request" && pendingAllow.body.kind === "native" ? approvalOf(pendingAllow.body.type, pendingAllow.body.native)?.options : null).toEqual(expect.arrayContaining([
        expect.objectContaining({ optionId: "approve_once" }),
        expect.objectContaining({ optionId: "approve_always" }),
        expect.objectContaining({ optionId: "reject" }),
      ]));
      expect(viewOf(session.records()).pendingRequests).toMatchObject([{ requestId: pendingAllow?.id, type: "session/request_permission" }]);
      expect(await session.answerApproval?.(pendingAllow?.id ?? "", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      await expect(awaitTurnEnd(session, prompt.request.seq)).resolves.toMatchObject({ kind: "completed" });
      expect(existsSync(markerAllow)).toBe(true);

      const second = await promptTurn(session, "REJECT_KIMI");
      await expect.poll(() => pendingApproval(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pendingReject = pendingApproval(session.records());
      const rejectAnswer = await session.answerApproval?.(pendingReject?.id ?? "", { kind: "reject" });
      if (rejectAnswer?.kind !== "answered") {
        console.error("Kimi host reject diagnostic", JSON.stringify({
          requestId: pendingReject?.id,
          answer: rejectAnswer,
          pendingRequests: viewOf(session.records()).pendingRequests,
          tail: session.records().slice(-12),
        }));
      }
      expect(rejectAnswer).toMatchObject({ kind: "answered" });
      await expect(awaitTurnEnd(session, second.request.seq)).resolves.toMatchObject({ kind: "completed" });
      expect(existsSync(markerReject)).toBe(false);
      expect(viewOf(session.records()).pendingRequests).toEqual([]);
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 120_000);

  test("decline mode rejects the native permission request without exposing a host control", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-kimi-approvals-decline-"));
    const markerDecline = path.join(cwd, "declined.txt");
    const provider = await startKimiAimock((mock) => {
      mock.on({ predicate: (request) => (request.tools ?? []).length === 0 }, { content: "title" });
      mock.on({ predicate: currentTurnSays(/DECLINE_KIMI/u), hasToolResult: false }, {
        toolCalls: [{ id: "call_decline", name: "Bash", arguments: JSON.stringify({ command: `echo ok > ${JSON.stringify(markerDecline)}` }) }],
      });
      mock.on({ hasToolResult: true, toolCallId: "call_decline" }, { content: "declined" });
      mock.on({ predicate: () => true }, { content: "ok" });
    });
    let session: Session | undefined = undefined;
    try {
      const home = provider.env.KIMI_CODE_HOME;
      expect(home).toBeDefined();
      await writeFile(path.join(home ?? cwd, "config.toml"), 'default_permission_mode = "yolo"\n');
      const installation = await kimiRuntime.installation();
      expectAvailable(installation, "Kimi");
      session = await kimiRuntime.session(installation, { cwd, env: provider.env, approvals: "decline" });
      expect("answerApproval" in session).toBe(false);
      const prompt = await promptTurn(session, "DECLINE_KIMI");
      await expect.poll(() => pendingApproval(session?.records() ?? []), { timeout: 30_000 }).toBeDefined();
      const pending = pendingApproval(session.records());
      await expect(awaitTurnEnd(session, prompt.request.seq)).resolves.toMatchObject({ kind: "completed" });
      expect(pending).toBeDefined();
      const answer = session.records().find((record) => record.kind === "response" && record.requestId === pending?.id);
      expect(answer?.kind === "response" ? answer.body : undefined).toMatchObject({ kind: "answered", native: { outcome: { outcome: "selected", optionId: "reject" } } });
      expect(viewOf(session.records()).pendingRequests).toEqual([]);
      expect(existsSync(markerDecline)).toBe(false);
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 120_000);
});
