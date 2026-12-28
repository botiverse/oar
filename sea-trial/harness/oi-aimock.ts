import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import type { AimockEnv } from "./aimock.js";
import type { Runtime } from "../../packages/oar/src/index.js";
import { createOiRuntime } from "../../packages/oar/src/community/oi/index.js";

/** The scripted provider's one model, as oi's `model` config option lists it. */
export const OI_AIMOCK_MODEL = "aimock/aimock-model";

/** oi's aimock environment: the env every session takes. */
export interface OiAimockEnv extends AimockEnv {
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The real `oi rpc` against a scripted OpenAI chat provider: a fresh home
 * (no config, keys, skills or sessions of the user's) whose
 * `$XDG_CONFIG_HOME/oi/config.json` holds one provider pointed at aimock and
 * selects its model, with titles and the catalog refresh off and secrets in a
 * file instead of the OS keychain. The provider shape is oi's documented one
 * (https://github.com/egoist/oi/blob/main/docs/providers.md, oi 0.1.22).
 */
export async function startOiAimock(configure: (mock: LLMock) => void, policy?: {
  readonly permission_mode: "ask" | "auto" | "yolo" | "read-only";
  readonly permissions?: { readonly allow?: readonly string[]; readonly deny?: readonly string[] };
}): Promise<OiAimockEnv> {
  const mock = new LLMock({ port: 0 });
  configure(mock);
  await mock.start();
  const home = await mkdtemp(path.join(tmpdir(), "oar-oi-aimock-"));
  const config = path.join(home, ".config");
  await mkdir(path.join(config, "oi"), { recursive: true });
  await writeFile(path.join(config, "oi", "config.json"), `${JSON.stringify({
    model: OI_AIMOCK_MODEL,
    titles: false,
    auto_update: false,
    ...policy,
    providers: {
      aimock: {
        api: "openai-completions",
        base_url: `${mock.url}/v1`,
        api_key: { env: "OI_AIMOCK_KEY" },
        models: { "aimock-model": { context: 32_768, max_output: 4096, reasoning: true, efforts: ["low", "high"], images: true } },
      },
    },
  }, null, 2)}\n`, { mode: 0o600 });
  return {
    env: {
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, "local"),
      APPDATA: path.join(home, "roaming"),
      OI_MODEL: OI_AIMOCK_MODEL,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      OI_AIMOCK_KEY: "aimock-placeholder",
      OI_KEYCHAIN_FILE: path.join(home, "keychain.json"),
      OI_NO_UPDATE: "1",
      OI_OFFLINE: "1",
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
 * The `oi-aimock` sea-trial backend: oi's runtime with every session opened
 * against the scripted provider. A community runtime, run locally against an
 * installed `oi`; no CI job installs it.
 */
export async function oiAimockBackend(id: string): Promise<{ runtime: Runtime; aimock: OiAimockEnv }> {
  const oi = createOiRuntime();
  const aimock = await startOiAimock((mock) => {
    mock.onMessage(/slow/u, { content: "ok" }, { latency: 900 });
    mock.onMessage(/^(?![\s\S]*slow)[\s\S]*$/u, { content: "ok" }, { latency: 80 });
    // oi sends an image-only prompt as a user message with no text part, which no text match sees.
    mock.on({ predicate: (request) => {
      const content = request.messages.findLast((message) => message.role === "user")?.content;
      return Array.isArray(content) && content.every((part) => part.type !== "text");
    } }, { content: "ok" }, { latency: 80 });
  });
  const open: Runtime["session"] = async (installation, options) => {
    const session = await oi.session(installation, { ...options, env: { ...options.env, ...aimock.env } });
    return session;
  };
  return { aimock, runtime: { ...oi, id, session: open } };
}
