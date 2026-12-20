/* oxlint-disable max-statements, import/max-dependencies -- Kimi approval policy is verified against the real CLI and aimock provider. */
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { awaitTurnEnd, kimiRuntime, type RawEvent, type Session } from "../../packages/oar/src/index.js";
import { startKimiAimock } from "../harness/aimock-acp.js";
import { expectAvailable, promptTurn } from "./support/asserts.js";

function pendingApproval(records: readonly RawEvent[]): Extract<RawEvent, { kind: "request" }> | undefined {
  return records.findLast((record): record is Extract<RawEvent, { kind: "request" }> =>
    record.kind === "request" && record.direction === "toApp" && record.body.kind === "native" && record.body.type === "session/request_permission");
}

describe.skipIf(process.env.OAR_TEST !== "kimi-aimock")("Kimi SessionOptions.approvals", () => {
  test("host mode overrides default_permission_mode, holds the native permission request, and allows Bash", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-kimi-approvals-host-"));
    const marker = path.join(cwd, "approved.txt");
    const provider = await startKimiAimock((mock) => {
      mock.onMessage(/APPROVE_KIMI/u, (request) => {
        const toolResult = request.messages.findLast((message) => message.role === "tool");
        if (toolResult === undefined) {
          return { toolCalls: [{ id: "kimi-approval-call", name: "Bash", arguments: JSON.stringify({ command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(marker)}, "approved")'` }) }] };
        }
        return { content: "approved" };
      });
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
      const pending = pendingApproval(session.records());
      expect(pending).toBeDefined();
      expect(pending?.body.kind === "native" ? approvalOf(pending.body.type, pending.body.native)?.options.length : 0).toBeGreaterThan(0);
      expect(await session.answerApproval?.(pending?.id ?? "", { kind: "allow_once" })).toMatchObject({ kind: "answered" });
      await expect(awaitTurnEnd(session, prompt.request.seq)).resolves.toMatchObject({ kind: "completed" });
      await expect(access(marker)).resolves.toBeUndefined();
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 120_000);

  test("decline mode rejects the native permission request without exposing a host control", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "oar-kimi-approvals-decline-"));
    const provider = await startKimiAimock((mock) => {
      mock.onMessage(/DECLINE_KIMI/u, () => ({ toolCalls: [{ id: "kimi-decline-call", name: "Bash", arguments: JSON.stringify({ command: "echo declined" }) }] }));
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
      await expect(awaitTurnEnd(session, prompt.request.seq)).resolves.toMatchObject({ kind: "completed" });
      expect(pendingApproval(session.records())).toBeUndefined();
    } finally {
      await session?.dispose();
      await provider.stop();
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 120_000);
});
