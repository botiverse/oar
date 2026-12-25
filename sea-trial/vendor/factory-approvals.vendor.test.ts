/* oxlint-disable import/max-dependencies, eslint/max-statements -- Check the real reverse RPC, tool side effect, and session projection together. */
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { factoryRuntime } from "../../packages/oar/src/runtimes/factory/index.js";
import { approvalOf } from "../../packages/oar/src/observe/approvals.js";
import { appRequestKind } from "../../packages/oar/src/observe/app-requests.js";
import { viewOf } from "../../packages/oar/src/observe/session-view.js";
import { awaitTurnEnd, promptAndWait } from "../../packages/oar/src/observe/turns.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { FACTORY_AIMOCK_MODEL, startFactoryAimock } from "../harness/factory-aimock.js";
import { expectAvailable } from "./support/asserts.js";

const command = "echo approved > factory-approval.txt";
// A cold Windows CLI may spend over 30s starting the first model request.
const timeoutMs = process.platform === "win32" ? 90_000 : 60_000;

async function providerForPermission() {
  return startFactoryAimock(mock => {
    // Droid also asks for a title without tools. Only the agent gets a tool call.
    mock.on({ predicate: () => true }, request => {
      if ((request.tools?.length ?? 0) > 0 && request.messages.at(-1)?.role !== "tool" && JSON.stringify(request.messages).includes("CHECK_PERMISSION")) {
        return { toolCalls: [{ name: "Execute", arguments: JSON.stringify({ command, riskLevel: "low", riskLevelReason: "local marker" }) }] };
      }
      return { content: "done" };
    }, { latency: 80 });
  });
}

function permission(session: Session) {
  const raw = session.records().find(record => record.kind === "request" && record.direction === "toApp" && record.body.kind === "native" && record.body.type === "droid.request_permission");
  return raw?.kind === "request" && raw.body.kind === "native" ? { id: raw.id, type: raw.body.type, native: raw.body.native } : undefined;
}

describe.skipIf(process.env.OAR_TEST !== "factory-aimock")("Factory host approvals", () => {
  test.each(["allow_once", "reject"] as const)("a low-impact Execute waits for %s", async kind => {
    const installation = await factoryRuntime.installation();
    expectAvailable(installation, "Factory droid");
    const provider = await providerForPermission();
    const marker = path.join(provider.cwd, "factory-approval.txt");
    let session: Session | undefined = undefined;
    try {
      const opened = await factoryRuntime.session(installation, {
        cwd: provider.cwd, env: provider.env, model: FACTORY_AIMOCK_MODEL, approvals: "host",
      });
      session = opened;
      const prompt = await opened.prompt("CHECK_PERMISSION");
      await expect.poll(() => permission(opened), { timeout: timeoutMs }).toBeDefined();
      const request = permission(opened);
      if (request === undefined) { throw new Error("missing droid permission request"); }
      expect(appRequestKind(request.type, request.native)).toBe("approval");
      const approval = approvalOf(request.type, request.native);
      expect(approval?.action).toMatchObject({ toolName: "Execute", input: { command } });
      expect(approval?.options.map(option => option.optionId)).toEqual(expect.arrayContaining(["proceed_once", "cancel"]));
      expect(viewOf(opened.records()).pendingRequests).toMatchObject([{ requestId: request.id }]);
      expect(existsSync(marker)).toBe(false);
      expect(await opened.answerApproval?.(request.id, { kind })).toMatchObject({
        kind: "answered", response: { body: { native: { result: { selectedOption: kind === "allow_once" ? "proceed_once" : "cancel" } } } },
      });
      expect(await awaitTurnEnd(opened, prompt.request.seq)).toMatchObject({ kind: kind === "allow_once" ? "completed" : "aborted" });
      expect(existsSync(marker)).toBe(kind === "allow_once");
      expect(viewOf(opened.records()).pendingRequests).toEqual([]);
      expect(await opened.answerApproval?.(request.id, { kind: "allow_once" })).toMatchObject({ kind: "rejected", code: "already_resolved" });
    } finally {
      await session?.dispose();
      await provider.stop();
    }
  }, timeoutMs + 90_000);

  test("decline reopens an unattended session without carrying over its automatic execution policy", async () => {
    const installation = await factoryRuntime.installation();
    expectAvailable(installation, "Factory droid");
    const provider = await providerForPermission();
    const options = { cwd: provider.cwd, env: provider.env, model: FACTORY_AIMOCK_MODEL };
    let session: Session | undefined = undefined;
    try {
      const initial = await factoryRuntime.session(installation, options);
      session = initial;
      expect(await promptAndWait(initial, "PREPARE", { timeoutMs })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      await initial.dispose();
      const resumed = await factoryRuntime.session(installation, { ...options, resume: initial.id, approvals: "decline" });
      session = resumed;
      expect("answerApproval" in resumed).toBe(false);
      expect(await promptAndWait(resumed, "CHECK_PERMISSION", { timeoutMs })).toMatchObject({ kind: "ended", outcome: { kind: "aborted" } });
      const request = permission(resumed);
      expect(request).toBeDefined();
      const answer = resumed.records().find(record => record.kind === "response" && record.requestId === request?.id);
      expect(answer).toMatchObject({ body: { kind: "answered", native: { result: { selectedOption: "cancel" } } } });
      expect(existsSync(path.join(provider.cwd, "factory-approval.txt"))).toBe(false);
    } finally {
      await session?.dispose();
      await provider.stop();
    }
  }, 2 * timeoutMs + 90_000);
});
