import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import type { AimockEnv } from "./aimock.js";
import type { Runtime } from "../../packages/oar/src/index.js";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";

/** The scripted provider's model, as omp names it (`provider/id`). */
export const OMP_AIMOCK_MODEL = "aimock/aimock-model";

/** omp's aimock environment: the env every session takes. */
export interface OmpAimockEnv extends AimockEnv {
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The real `omp --mode rpc` against a scripted OpenAI chat provider: a fresh
 * home (no config, keys, skills or sessions of the user's) whose
 * `~/.omp/agent/models.yml` declares one provider pointed at aimock, with a
 * reasoning model offering `low` and `high` (thinkingFormat pinned, so omp
 * sends no extra probing requests; experiments/omp-rpc/README.md). Pi's
 * `PI_CODING_AGENT_DIR` and `PI_CONFIG_DIR`, which omp also reads, are removed
 * from every session so the home holds.
 */
export async function startOmpAimock(configure: (mock: LLMock) => void): Promise<OmpAimockEnv> {
  const mock = new LLMock({ port: 0 });
  configure(mock);
  await mock.start();
  const home = await mkdtemp(path.join(tmpdir(), "oar-omp-aimock-"));
  await mkdir(path.join(home, ".omp", "agent"), { recursive: true });
  await writeFile(path.join(home, ".omp", "agent", "models.yml"), [
    "providers:",
    "  aimock:",
    `    baseUrl: ${mock.url}/v1`,
    "    api: openai-completions",
    "    apiKey: OMP_AIMOCK_KEY",
    "    models:",
    "      - id: aimock-model",
    "        name: aimock",
    "        reasoning: true",
    "        input: [text, image]",
    "        contextWindow: 32768",
    "        maxTokens: 4096",
    "        thinking:",
    "          mode: effort",
    "          efforts: [low, high]",
    "        compat:",
    "          thinkingFormat: openai",
    "",
  ].join("\n"), { mode: 0o600 });
  return {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      OMP_AIMOCK_KEY: "aimock-placeholder",
    },
    mock,
    raw: [],
    stop: async () => {
      await mock.stop();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

/**
 * The `omp-aimock` sea-trial backend: omp's runtime with every session and
 * model listing opened against the scripted provider, a session on its model
 * unless the case names one. A community runtime, run locally against an
 * installed `omp`; no CI job installs it.
 */
export async function ompAimockBackend(id: string): Promise<{ runtime: Runtime; aimock: OmpAimockEnv }> {
  const omp = createOmpRuntime();
  const aimock = await startOmpAimock((mock) => {
    mock.onMessage(/slow/u, { content: "ok" }, { latency: 900 });
    // An image-only prompt is a user message with no text part, which no text match sees.
    mock.on({ predicate: (request) => {
      const content = request.messages.findLast((message) => message.role === "user")?.content;
      return Array.isArray(content) && content.every((part) => part.type !== "text");
    } }, { content: "ok" }, { latency: 80 });
    mock.onMessage(/^(?![\s\S]*slow)[\s\S]*$/u, { content: "ok" }, { latency: 80 });
  });
  const open: Runtime["session"] = async (installation, options) => {
    const session = await omp.session(installation, { ...options, model: options.model ?? OMP_AIMOCK_MODEL, env: { ...options.env, ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
    return session;
  };
  const listModels: typeof omp.listModels = async (installation, options) => {
    const listed = await omp.listModels(installation, { ...options, env: { ...options?.env, ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
    return listed;
  };
  return { aimock, runtime: { ...omp, id, session: open, listModels } };
}
