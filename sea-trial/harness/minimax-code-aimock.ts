import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import type { AimockEnv } from "./aimock.js";

/** The custom provider's model as MiniMax Code's `model` config option names it. */
export const MINIMAX_CODE_AIMOCK_MODEL = "custom_provider:aimock/aimock-model";

/** MiniMax Code's aimock environment: the env every session takes. */
export interface MiniMaxCodeAimockEnv extends AimockEnv {
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The real `mcode acp` against a scripted OpenAI chat provider: a fresh
 * `MINIMAX_DATA_DIR` (no account, config or sessions of the user's) whose
 * `config.yaml` holds one custom provider pointed at aimock with a dummy key,
 * selected as the default model, and data contribution off. The shape is what
 * `mcode provider add --api-format openai-completions --use` writes (mcode 0.8.8).
 */
export async function startMiniMaxCodeAimock(
  configure: (mock: LLMock) => void,
  permissionMode?: "default" | "auto" | "bypassPermissions",
): Promise<MiniMaxCodeAimockEnv> {
  const mock = new LLMock({ port: 0 });
  configure(mock);
  await mock.start();
  const data = await mkdtemp(path.join(tmpdir(), "oar-minimax-code-aimock-"));
  await writeFile(path.join(data, "config.yaml"), [
    `defaultModel: ${MINIMAX_CODE_AIMOCK_MODEL}`,
    ...(permissionMode === undefined ? [] : [`permissionMode: ${permissionMode}`]),
    "dataContribution:",
    "  enabled: false",
    "custom_provider:",
    "  aimock:",
    "    name: aimock",
    "    kind: custom",
    "    enabled: true",
    "    api: openai-completions",
    "    options:",
    `      baseURL: ${mock.url}/v1`,
    "      authMode: api-key",
    "      apiKey: aimock",
    "    models:",
    "      aimock-model: {}",
    "",
  ].join("\n"), { mode: 0o600 });
  return {
    env: {
      MINIMAX_DATA_DIR: data,
      HOME: data,
      USERPROFILE: data,
      APPDATA: path.join(data, "appdata"),
      LOCALAPPDATA: path.join(data, "local"),
    },
    mock,
    raw: [],
    stop: async () => {
      await mock.stop();
      await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}
