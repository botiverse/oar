import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LLMock } from "@copilotkit/aimock";
import { versionAtLeast } from "../../packages/oar/src/shared/update.js";
import { startRawCapture, type RawProviderRequest, type ResponseRewrite } from "./raw-capture.js";
import type { AimockEnv } from "./aimock.js";

/** Matches Qwen's managed auto-memory prompt injection across both pre-0.28.6 and 0.28.6+ (where an empty catalog omits the user-message snapshot). */
export const QWEN_AUTO_MEMORY_CATALOG_REMINDER = /# auto memory|# Current auto-memory catalog|The auto-memory catalog is empty\./u;

/**
 * From 0.30.2 Qwen reads the context window of a model served on a private
 * host with these two GETs, at startup and around provider setup. They run no
 * model, so checks that OAR causes no model request leave them out.
 */
const QWEN_METADATA_PATHS: readonly string[] = ["/props", "/v1/models"];

/** The metadata paths this Qwen version reads: none before 0.30.2. */
export function qwenMetadataPaths(version: string): readonly string[] {
  return versionAtLeast(version, "0.30.2") ? QWEN_METADATA_PATHS : [];
}

export function isQwenMetadataRequest(method: string | undefined, url: string | undefined): boolean {
  return method === "GET" && url !== undefined && QWEN_METADATA_PATHS.includes(url);
}

/** The captured requests without Qwen's metadata reads. A GET has no body, and the capture keeps that as null. */
export function qwenModelRequests(raw: readonly RawProviderRequest[]): readonly RawProviderRequest[] {
  return raw.filter(({ path: url, body }) => !(body === null && isQwenMetadataRequest("GET", url)));
}

/** Qwen's real stream-json harness, with all home/project state isolated from local logins. */
export async function startQwenAimock(configure?: (mock: LLMock) => void, rewriteResponse?: ResponseRewrite): Promise<AimockEnv & { readonly cwd: string; readonly env: Readonly<Record<string, string>> }> {
  const mock = new LLMock({ port: 0 });
  if (configure === undefined) {
    mock.onMessage(/slow/u, { content: "ok" }, { latency: 900 });
    mock.onMessage(/^(?![\s\S]*slow)[\s\S]*$/u, { content: "ok" }, { latency: 80 });
  } else { configure(mock); }
  await mock.start();
  const capture = await startRawCapture(mock.url, rewriteResponse);
  const home = await mkdtemp(path.join(tmpdir(), "oar-qwen-aimock-"));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  await mkdir(path.join(home, ".qwen"));
  await writeFile(path.join(home, ".qwen", "settings.json"), JSON.stringify({
    modelProviders: { openai: [{ id: "gpt-5.1", name: "Local reasoning model", baseUrl: `${capture.url}/v1`, envKey: "OPENAI_API_KEY",
      capabilities: { reasoning: { efforts: ["low", "medium", "high"], defaultEffort: "medium" } } }] },
    security: { auth: { selectedType: "openai" } }, model: { name: "gpt-5.1" },
  }));
  return {
    cwd, mock, raw: capture.requests,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, "config"),
      OPENAI_API_KEY: "aimock",
      OPENAI_BASE_URL: `${capture.url}/v1`,
      OPENAI_MODEL: "gpt-5.1",
      QWEN_CODE_SUPPRESS_YOLO_WARNING: "1",
      DASHSCOPE_API_KEY: "",
      QWEN_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      GEMINI_API_KEY: "",
      NO_PROXY: "*",
    },
    stop: async () => {
      await capture.stop(); await mock.stop();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

/** Each new behavior session gets a separate native store; a resume reuses the returned environment. */
export async function isolatedQwenEnvironment(aimock: Awaited<ReturnType<typeof startQwenAimock>>): Promise<Readonly<Record<string, string>>> {
  const parent = path.dirname(aimock.cwd);
  const home = await mkdtemp(path.join(parent, "session-home-"));
  await mkdir(path.join(home, ".qwen"));
  await copyFile(path.join(parent, ".qwen", "settings.json"), path.join(home, ".qwen", "settings.json"));
  return { ...aimock.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "config") };
}
