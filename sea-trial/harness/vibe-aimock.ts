import { chmod, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock, type ChatCompletionRequest } from "@copilotkit/aimock";
import { removeFixtureDirectory } from "./fixture-directory-cleanup.js";
import type { AimockEnv } from "./aimock.js";

export const VIBE_AIMOCK_MODEL = "aimock-model";

/** Vibe's aimock environment: the env every session takes, and the state directory it reads. */
export interface VibeAimockEnv extends AimockEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly vibeHome: string;
}

/** The user text of a chat request, which is what the base fixtures key on. */
function userText(request: ChatCompletionRequest): string {
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))
    .join("\n");
}

/**
 * One short answer per request, and a long one for a prompt mentioning
 * "slow", which the abort and mid-turn cases need. Matched by predicate
 * rather than by message text: against vibe-acp 3.2.1 a text-keyed
 * `onMessage` fixture answered no request at all ("No fixture matched", 404)
 * while the same body replayed against a fresh mock matched, so the predicate
 * form is what this backend stands on.
 */
function baseFixtures(mock: LLMock): void {
  mock.on({ predicate: (request) => userText(request).includes("slow") }, { content: "ok" }, { latency: 900 });
  mock.on({ predicate: () => true }, { content: "ok" }, { latency: 80 });
}

/**
 * Vibe writes its plugin packages read-only, so a recursive removal is refused
 * until the directories are writable again. Best effort: a directory that
 * cannot be reached is left for the removal itself to report.
 */
async function makeRemovable(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const full = path.join(directory, entry.name);
    await chmod(full, 0o755).catch(() => null);
    await makeRemovable(full);
  }));
}

/**
 * `config.toml` naming one generic OpenAI-compatible provider. `models` is a
 * map keyed by alias, not an array of tables, and `api_key_env_var` is
 * optional (experiments/vibe-acp/README.md).
 */
function configText(url: string): string {
  return [
    `active_model = ${JSON.stringify(VIBE_AIMOCK_MODEL)}`,
    "enable_telemetry = false",
    "enable_update_checks = false",
    "enable_model_catalog = false",
    "enable_builtin_models = false",
    // Failures answer once: the suite measures the runtime's report, not a retry ladder.
    "api_retry_max_elapsed_time = 0.1",
    'default_approval_policy = "auto-approve"',
    "",
    "[session_logging]",
    "enabled = true",
    "generate_titles = false",
    "",
    "[[providers]]",
    'name = "aimock"',
    `api_base = ${JSON.stringify(`${url}/v1`)}`,
    'api_style = "openai"',
    'backend = "generic"',
    'api_key_env_var = "AIMOCK_API_KEY"',
    "",
    `[models.${VIBE_AIMOCK_MODEL}]`,
    `name = ${JSON.stringify(VIBE_AIMOCK_MODEL)}`,
    'provider = "aimock"',
    `alias = ${JSON.stringify(VIBE_AIMOCK_MODEL)}`,
    'display_name = "aimock"',
    "",
  ].join("\n");
}

/**
 * The real `vibe-acp` against a scripted OpenAI chat provider: a fresh
 * `HOME`, `VIBE_HOME` and `XDG_*` tree (no config, sessions or logs of the
 * user's), and Vibe's `aimock` provider pointed at it with a dummy key.
 */
export async function startVibeAimock(configure: (mock: LLMock) => void = baseFixtures): Promise<VibeAimockEnv> {
  const mock = new LLMock({ port: 0 });
  configure(mock);
  await mock.start();
  const root = await mkdtemp(path.join(tmpdir(), "oar-vibe-aimock-"));
  const home = path.join(root, "home");
  const vibeHome = path.join(root, "vibe");
  const cwd = path.join(root, "project");
  await Promise.all([home, vibeHome, cwd].map(async (directory) => { await mkdir(directory, { recursive: true }); }));
  await writeFile(path.join(vibeHome, "config.toml"), configText(mock.url));
  return {
    cwd,
    vibeHome,
    mock,
    raw: [],
    env: {
      HOME: home,
      VIBE_HOME: vibeHome,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      AIMOCK_API_KEY: "aimock",
      NO_COLOR: "1",
    },
    stop: async () => {
      await mock.stop();
      await makeRemovable(root);
      await removeFixtureDirectory(root, "vibe-aimock-home");
    },
  };
}
