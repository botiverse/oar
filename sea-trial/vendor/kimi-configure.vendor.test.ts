/* oxlint-disable import/max-dependencies -- The vendor test wires a real Kimi ACP session to the aimock provider and inspects its raw requests. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { kimiRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { startKimiAimock } from "../harness/aimock-acp.js";
import { expectAvailable } from "./support/asserts.js";

const kimiInstallation = kimiRuntime.installation;

describe.skipIf(process.env.OAR_TEST !== "kimi-aimock")("Kimi ACP Session.configure", () => {
  test("a live model and effort change reaches the provider on the next turn", async () => {
    const provider = await startKimiAimock((mock) => { mock.onMessage(/[\s\S]*/u, { content: "ok" }); });
    const home = provider.env.KIMI_CODE_HOME;
    const endpoint = provider.env.KIMI_MODEL_BASE_URL;
    assert.ok(home !== undefined && endpoint !== undefined);
    await writeFile(path.join(home, "config.toml"), [
      "default_model = \"oar-first\"",
      "telemetry = false",
      "[providers.aimock]",
      "type = \"openai\"",
      `base_url = "${endpoint}/v1"`,
      "api_key = \"aimock\"",
      "[models.\"oar-first\"]",
      "provider = \"aimock\"",
      "model = \"oar-first\"",
      "max_context_size = 128000",
      "capabilities = [\"thinking\", \"always_thinking\", \"tool_use\"]",
      "support_efforts = [\"low\", \"high\"]",
      "default_effort = \"low\"",
      "[models.\"oar-second\"]",
      "provider = \"aimock\"",
      "model = \"oar-second\"",
      "max_context_size = 128000",
      "capabilities = [\"thinking\", \"always_thinking\", \"tool_use\"]",
      "support_efforts = [\"low\", \"high\"]",
      "default_effort = \"low\"",
      "",
    ].join("\n"));
    const env = Object.fromEntries(Object.entries(provider.env).filter(([key]) => !key.startsWith("KIMI_MODEL_")));
    let session: Session | undefined = undefined;
    try {
      const installation = await kimiInstallation();
      expectAvailable(installation, "kimi");
      session = await kimiRuntime.session(installation, { cwd: home, env });
      expect(session.model().value).toBe("oar-first");
      expect(await promptAndWait(session, "before configure", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(await session.configure?.({ model: "oar-second", effort: "high" })).toMatchObject({ kind: "accepted" });
      expect(session.model().value).toBe("oar-second");
      expect(session.effort().value).toBe("high");
      expect(await promptAndWait(session, "after configure", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const calls = provider.raw
        .map(request => asRecord(request.body))
        .filter((body): body is Record<string, unknown> => Array.isArray(body?.messages) && typeof body.model === "string");
      expect(calls.slice(-2).map(body => ({ model: body.model, effort: body.reasoning_effort }))).toEqual([
        { model: "oar-first", effort: "low" },
        { model: "oar-second", effort: "high" },
      ]);
    } finally {
      await session?.dispose();
      await provider.stop();
    }
  }, 120_000);
});
