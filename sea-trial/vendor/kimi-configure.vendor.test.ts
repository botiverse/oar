/* oxlint-disable eslint/max-statements, import/max-dependencies -- Drives one real Kimi ACP session across multi-model switching, rollback, and provider turn verification. */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { kimiRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startKimiAimock } from "../harness/aimock-acp.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

const kimiInstallation = kimiRuntime.installation;
const kimiSession = kimiRuntime.session;

function multiModelConfig(baseUrl: string): string {
  return [
    'default_model = "model-plain"',
    "",
    "[providers.local]",
    'type = "openai"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'api_key = "aimock"',
    "",
    "[models.model-plain]",
    'provider = "local"',
    'model = "plain-v1"',
    "max_context_size = 128000",
    "capabilities = []",
    "",
    "[models.model-think-a]",
    'provider = "local"',
    'model = "think-a-v1"',
    "max_context_size = 128000",
    'capabilities = ["thinking"]',
    "",
    "[models.model-think-b]",
    'provider = "local"',
    'model = "think-b-v1"',
    "max_context_size = 128000",
    'capabilities = ["thinking"]',
    "",
  ].join("\n");
}

function withoutSingleModelEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const copy: Record<string, string> = { ...env };
  delete copy.KIMI_MODEL_NAME;
  delete copy.KIMI_MODEL_API_KEY;
  delete copy.KIMI_MODEL_BASE_URL;
  delete copy.KIMI_MODEL_PROVIDER_TYPE;
  delete copy.KIMI_MODEL_CAPABILITIES;
  return copy;
}

describe.skipIf(process.env.OAR_TEST !== "kimi-aimock")("kimi ACP Session.configure", () => {
  test("switches across non-thinking and thinking models, rolls back failed combined changes, and runs the configured model", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oar-kimi-configure-"));
    const provider = await startKimiAimock((mock) => {
      mock.addFixture({
        match: { predicate: currentTurnSays(/configured-turn-check/u) },
        response: { content: "ok" },
      });
    });
    const kimiHome = provider.env.KIMI_CODE_HOME;
    const baseUrl = provider.env.KIMI_MODEL_BASE_URL;
    assert.ok(kimiHome !== undefined && baseUrl !== undefined);
    await writeFile(path.join(kimiHome, "config.toml"), multiModelConfig(baseUrl));
    const installation = await kimiInstallation();
    expectAvailable(installation, "kimi");
    let session: Session | undefined = undefined;
    try {
      session = await kimiSession(installation, { cwd: directory, env: withoutSingleModelEnv(provider.env) });
      expect(typeof session.configure).toBe("function");
      expect(session.model().value).toBe("model-plain");
      expect(await session.configure?.({ effort: "on" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect(await session.configure?.({ model: "model-think-a" })).toMatchObject({ kind: "accepted" });
      expect(session.model().value).toBe("model-think-a");
      expect(await session.configure?.({ effort: "on" })).toMatchObject({ kind: "accepted" });
      expect(session.effort().value).toBe("on");
      expect(await session.configure?.({ effort: null })).toMatchObject({ kind: "rejected", code: "unsupported" });
      expect(await session.configure?.({ model: "model-think-b", effort: "bogus" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect([session.model().value, session.effort().value]).toEqual(["model-think-a", "on"]);
      expect(await session.configure?.({ model: "model-plain", effort: "on" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect([session.model().value, session.effort().value]).toEqual(["model-think-a", "on"]);
      expect(await promptAndWait(session, "configured-turn-check", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      expect(provider.raw.map(request => asRecord(request.body)?.model)).toContain("think-a-v1");
    } finally {
      await session?.dispose();
      await provider.stop();
      await removeFixtureDirectory(directory, "kimi-configure");
    }
  }, 120_000);
});
