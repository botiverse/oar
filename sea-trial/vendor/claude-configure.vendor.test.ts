import { asRecord } from "../../packages/oar/src/shared/json.js";
import { claudeInstallation, claudeRuntime, defineRuntime } from "../../packages/oar/src/index.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { startClaudeAimock, type AimockEnv } from "../harness/aimock.js";
import { runtimeUnderTest } from "../harness/subject.js";
import { runTurn } from "./support/asserts.js";
import { describe, expect, test } from "vitest";

const enabled = process.env.OAR_TEST === "claude-aimock";
const runtime = defineRuntime({ id: "claude-aimock", installation: claudeInstallation, session: claudeRuntime.session });

function messages(env: AimockEnv): readonly Record<string, unknown>[] {
  return env.raw
    .filter(request => request.path.includes("/v1/messages"))
    .map(request => asRecord(request.body))
    .filter((body): body is Record<string, unknown> => body !== null);
}

function lastMessage(env: AimockEnv): Record<string, unknown> {
  const body = messages(env).at(-1);
  if (body === undefined) { throw new Error(JSON.stringify(env.raw)); }
  return body;
}

describe.skipIf(!enabled)("claude Session.configure vendor behavior", () => {
  test("applies model and effort before the next turn, then records an effort-less model", async () => {
    const env = await startClaudeAimock(undefined, { captureRaw: true });
    let session: Session | undefined = undefined;
    try {
      session = await runtimeUnderTest(runtime, env.env).startSession({ model: "opus", effort: "low" });
      expect(await session.configure?.({ model: "claude-opus-4-6", effort: "high" })).toMatchObject({ kind: "accepted" });
      await runTurn(session, "high turn");
      expect(lastMessage(env)).toMatchObject({ model: "claude-opus-4-6", output_config: { effort: "high" } });
      expect(await session.configure?.({ model: "claude-haiku-4-5-20251001" })).toMatchObject({ kind: "accepted" });
      expect(session.effort().value).toBeNull();
      await runTurn(session, "effortless turn");
      expect(lastMessage(env).model).toBe("claude-haiku-4-5-20251001");
      expect(asRecord(lastMessage(env).output_config)?.effort).toBeUndefined();
    } finally {
      await session?.dispose();
      await env.stop();
    }
  }, 180_000);

  test("refuses a clamped effort and keeps the previous effort on the next turn", async () => {
    const env = await startClaudeAimock(undefined, { captureRaw: true });
    let session: Session | undefined = undefined;
    try {
      session = await runtimeUnderTest(runtime, env.env).startSession({ model: "claude-opus-4-6", effort: "low" });
      expect(await session.configure?.({ effort: "xhigh" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect(session.effort().value).toBe("low");
      await runTurn(session, "kept effort");
      expect(asRecord(lastMessage(env).output_config)?.effort).toBe("low");
    } finally {
      await session?.dispose();
      await env.stop();
    }
  }, 180_000);

  test("clears a failed combined effort before restoring an effort-less model", async () => {
    const env = await startClaudeAimock(undefined, { captureRaw: true });
    let session: Session | undefined = undefined;
    try {
      session = await runtimeUnderTest(runtime, env.env).startSession({ model: "claude-haiku-4-5-20251001" });
      expect(await session.configure?.({ model: "claude-opus-4-6", effort: "xhigh" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect(session.model().value).toBe("claude-haiku-4-5-20251001");
      expect(session.effort().value).toBeNull();
      expect(await session.configure?.({ model: "opus" })).toMatchObject({ kind: "accepted" });
      expect(session.effort().value).not.toBe("xhigh");
      await runTurn(session, "no revived flag");
      expect(asRecord(lastMessage(env).output_config)?.effort).not.toBe("xhigh");
    } finally {
      await session?.dispose();
      await env.stop();
    }
  }, 180_000);
});
