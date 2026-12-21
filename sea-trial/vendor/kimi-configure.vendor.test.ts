/* oxlint-disable eslint/max-statements, import/max-dependencies -- Drives one real Kimi ACP session across multi-model switching, rollback, and provider turn verification. */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { kimiRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { kimiAcpProfile } from "../../packages/oar/src/runtimes/kimi/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startKimiAimock, type AcpAimockEnv } from "../harness/aimock-acp.js";
import { stopFixtureWithDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";
import { currentTurnSays } from "./support/echo-mcp.js";

const kimiInstallation = kimiRuntime.installation;
const openKimiAcp = acpSession(kimiAcpProfile);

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

function withoutSingleModelEnv(env: Readonly<Record<string, string>>): Record<string, string | null> {
  const copy: Record<string, string | null> = { ...env };
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase().startsWith("KIMI_MODEL_")) { copy[key] = null; }
  }
  copy.KIMI_MODEL_NAME = null;
  copy.KIMI_MODEL_API_KEY = null;
  copy.KIMI_MODEL_BASE_URL = null;
  copy.KIMI_MODEL_PROVIDER_TYPE = null;
  copy.KIMI_MODEL_CAPABILITIES = null;
  copy.KIMI_CODE_BASE_URL = null;
  copy.KIMI_CODE_OAUTH_HOST = null;
  copy.KIMI_OAUTH_HOST = null;
  return copy;
}

describe.skipIf(process.env.OAR_TEST !== "kimi-aimock")("kimi ACP Session.configure", () => {
  test("switches across non-thinking and thinking models, rolls back failed combined changes, and runs the configured model", async () => {
    const installation = await kimiInstallation();
    expectAvailable(installation, "kimi");
    let directory = "";
    let provider: AcpAimockEnv | null = null;
    let session: Session | undefined = undefined;
    try {
      directory = await mkdtemp(path.join(tmpdir(), "oar-kimi-configure-"));
      provider = await startKimiAimock((mock) => {
        mock.addFixture({
          match: { predicate: currentTurnSays(/configured-turn-check/u) },
          response: { content: "ok" },
        });
      });
      const kimiHome = provider.env.KIMI_CODE_HOME;
      const baseUrl = provider.env.KIMI_MODEL_BASE_URL;
      assert.ok(kimiHome !== undefined && baseUrl !== undefined);
      await writeFile(path.join(kimiHome, "config.toml"), multiModelConfig(baseUrl));
      session = await openKimiAcp(installation, { cwd: directory, env: withoutSingleModelEnv(provider.env) });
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
      try { await session?.dispose(); }
      finally { await stopFixtureWithDirectory(provider, directory, "kimi-configure"); }
    }
  }, 120_000);
});
