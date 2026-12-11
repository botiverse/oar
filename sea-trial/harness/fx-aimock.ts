import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import type { AimockEnv } from "./aimock.js";

/** The scripted connection's one model, as fx's `model` config option lists it. */
export const FX_AIMOCK_MODEL = "aimock-model";

/** fx's aimock environment: the env every session takes. */
export interface FxAimockEnv extends AimockEnv {
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The real `fx acp` against a scripted OpenAI chat provider: a fresh
 * `FX_HOME` (no account, settings or sessions of the user's) whose
 * `settings.json` holds one custom connection pointed at aimock without
 * auth, selected as the provider, with background upgrades and the keychain
 * off. The connection shape is fx's documented `providers` entry
 * (https://fx.sh/docs/configure-fx/custom-model-connections, fx 0.0.20).
 */
export async function startFxAimock(configure: (mock: LLMock) => void): Promise<FxAimockEnv> {
  const mock = new LLMock({ port: 0 });
  configure(mock);
  await mock.start();
  const home = await mkdtemp(path.join(tmpdir(), "oar-fx-aimock-"));
  await writeFile(path.join(home, "settings.json"), `${JSON.stringify({
    provider: "aimock",
    providers: {
      aimock: {
        protocol: "openai-chat-completions",
        base_url: `${mock.url}/v1`,
        auth: { type: "none" },
        model_metadata: {
          [FX_AIMOCK_MODEL]: {
            context_window: 32_768,
            max_output_tokens: 4096,
            supports_tool_use: true,
            supports_vision: true,
            reasoning_efforts: { low: { reasoning_effort: "low" }, high: { reasoning_effort: "high" } },
          },
        },
      },
    },
    models: { aimock: FX_AIMOCK_MODEL },
  }, null, 2)}\n`, { mode: 0o600 });
  return {
    env: { FX_HOME: home, FX_AUTO_UPGRADE: "0", FX_DISABLE_KEYCHAIN: "1", FX_NO_OPEN_BROWSER: "1" },
    mock,
    raw: [],
    stop: async () => {
      await mock.stop();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}
