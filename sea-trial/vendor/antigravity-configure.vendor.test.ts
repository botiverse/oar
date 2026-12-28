/* oxlint-disable eslint/max-statements -- Native configure and provider evidence share one real ACP session. */
import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { antigravityRuntime, type Session } from "../../packages/oar/src/index.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startAntigravityAimock } from "../harness/aimock-acp.js";
import { runtimeUnderTest } from "../harness/subject.js";
import { expectAvailable } from "./support/asserts.js";

const enabled = process.env.OAR_TEST === "antigravity-aimock";

function providerBodies(raw: readonly { readonly body: unknown }[]): readonly Record<string, unknown>[] {
  return raw.flatMap(request => {
    const body = asRecord(request.body);
    return body === null ? [] : [body];
  });
}

describe.skipIf(!enabled)("Antigravity ACP Session.configure", () => {
  test("switches model and effort, reaches the provider, and rolls back a refused combined change", async () => {
    const env = await startAntigravityAimock(mock => { mock.onMessage(/AGY_CONFIGURE_OK/u, { content: "AGY_CONFIGURE_OK" }); });
    let session: Session | undefined = undefined;
    try {
      const installation = await antigravityRuntime.installation();
      expectAvailable(installation, "antigravity");
      session = await runtimeUnderTest(antigravityRuntime, env.env).startSession({ model: "gemini-3.1-pro", effort: "low" });
      expect(typeof session.configure).toBe("function");
      expect(await session.configure?.({ model: "gemini-3.8-flash", effort: "high" })).toMatchObject({ kind: "accepted" });
      expect([session.model().value, session.effort().value]).toEqual(["gemini-3.8-flash", "high"]);

      const offset = env.raw.length;
      expect(await promptAndWait(session, "AGY_CONFIGURE_OK", { timeoutMs: 60_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const bodies = providerBodies(env.raw.slice(offset));
      expect(bodies.some(body => JSON.stringify(body.generationConfig).includes('"thinkingLevel":"HIGH"'))).toBe(true);
      expect(env.raw.slice(offset).some(request => request.path.includes("gemini-3.8-flash"))).toBe(true);

      expect(await session.configure?.({ model: "gemini-3.1-pro", effort: "unsupported-effort" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect([session.model().value, session.effort().value]).toEqual(["gemini-3.8-flash", "high"]);
    } finally {
      await session?.dispose();
      await env.stop();
    }
  }, 180_000);

  test("clears effort when a native model switch explicitly returns no thought-level option", async ({ skip }) => {
    const env = await startAntigravityAimock(() => {});
    let session: Session | undefined = undefined;
    try {
      const installation = await antigravityRuntime.installation();
      expectAvailable(installation, "antigravity");
      const home = env.env.HOME;
      assert.ok(home !== undefined);
      const listed = await antigravityRuntime.listModels(installation, { cwd: home, env: env.env });
      const noEffort = listed.kind === "ok"
        ? listed.models.find(model => model.effortLevels === undefined && model.effortUnavailableReason === undefined)
        : undefined;
      if (noEffort === undefined) {
        skip("The installed Antigravity catalog did not expose a model without a thought-level option");
        return;
      }
      session = await runtimeUnderTest(antigravityRuntime, env.env).startSession({ model: "gemini-3.8-flash", effort: "low" });
      assert.ok(session.configure !== undefined);
      expect(await session.configure({ model: noEffort.id })).toMatchObject({ kind: "accepted" });
      expect(session.model().value).toBe(noEffort.id);
      expect(session.effort().value).toBeNull();
    } finally {
      await session?.dispose();
      await env.stop();
    }
  }, 180_000);
});
