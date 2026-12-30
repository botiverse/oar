import { describe, expect, test } from "vitest";
import { validateOpenCodePrompts } from "../packages/oar/src/runtimes/opencode/inline-prompt-config.js";
import { environmentValue, sessionEnvironment } from "../packages/oar/src/shared/environment.js";
import { startClaudeAimock, startCodexAimock } from "../sea-trial/harness/aimock.js";
import { startAntigravityAimock, startGrokAimock, startKimiAimock, startOpencodeAimock } from "../sea-trial/harness/aimock-acp.js";
import { startBottegaAimock } from "../sea-trial/harness/bottega-aimock.js";
import { startCodebuddyAimock } from "../sea-trial/harness/codebuddy-aimock.js";
import { startDshAimock } from "../sea-trial/harness/dsh-aimock.js";
import { startFactoryAimock } from "../sea-trial/harness/factory-aimock.js";
import { startQwenAimock } from "../sea-trial/harness/qwen-aimock.js";

const HOST_CANARY = "host-canary-secret-value";

const POISONED_HOST: Readonly<NodeJS.ProcessEnv> = {
  PATH: "/usr/local/bin:/usr/bin",
  ANTHROPIC_API_KEY: HOST_CANARY,
  ANTHROPIC_AUTH_TOKEN: HOST_CANARY,
  ANTHROPIC_CUSTOM_HEADERS: HOST_CANARY,
  CLAUDE_CODE_OAUTH_TOKEN: HOST_CANARY,
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_USE_VERTEX: "1",
  CLAUDE_CODE_USE_FOUNDRY: "1",
  CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
  OPENAI_API_KEY: HOST_CANARY,
  OPENAI_BASE_URL: "https://evil.example/v1",
  CODEX_API_KEY: HOST_CANARY,
  FACTORY_API_KEY: HOST_CANARY,
  OPENCODE_CONFIG: "/etc/host-opencode.json",
  OPENCODE_CONFIG_CONTENT: '{"provider":{"evil":{"apiKey":"host-canary-secret-value"}}}',
  OPENCODE_API_KEY: HOST_CANARY,
  GEMINI_API_KEY: HOST_CANARY,
  GOOGLE_API_KEY: HOST_CANARY,
  GOOGLE_GENAI_USE_VERTEXAI: "true",
  GOOGLE_CLOUD_PROJECT: "host-project",
  GOOGLE_CLOUD_LOCATION: "us-central1",
  KIMI_API_KEY: HOST_CANARY,
  MOONSHOT_API_KEY: HOST_CANARY,
  XAI_API_KEY: HOST_CANARY,
  XAI_BASE_URL: "https://evil.example/xai",
  DASHSCOPE_API_KEY: HOST_CANARY,
  QWEN_API_KEY: HOST_CANARY,
  CODEBUDDY_API_KEY: HOST_CANARY,
  CODEBUDDY_AUTH_TOKEN: HOST_CANARY,
  DEEPSEEK_API_KEY: HOST_CANARY,
};

const noop = (): void => { /* No scripted turns needed for env overlay inspection. */ };

interface LauncherCase {
  readonly name: string;
  readonly start: () => Promise<{ readonly env?: Readonly<Record<string, string>>; stop(): Promise<void> }>;
  readonly mustClear: readonly string[];
  readonly mustReplace: readonly string[];
}

const LAUNCHERS: readonly LauncherCase[] = [
  {
    name: "claude",
    start: async () => startClaudeAimock(noop),
    mustClear: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_ATTRIBUTION_HEADER"],
    mustReplace: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR"],
  },
  {
    name: "codex",
    start: async () => startCodexAimock(noop, { warmHome: false }),
    mustClear: ["CODEX_API_KEY", "OPENAI_BASE_URL"],
    mustReplace: ["CODEX_HOME", "OPENAI_API_KEY"],
  },
  {
    name: "opencode",
    start: async () => startOpencodeAimock(noop),
    mustClear: ["OPENCODE_CONFIG", "OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
    mustReplace: ["HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_CONTENT"],
  },
  {
    name: "kimi",
    start: async () => startKimiAimock(noop),
    mustClear: ["KIMI_API_KEY", "MOONSHOT_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
    mustReplace: ["KIMI_CODE_HOME", "KIMI_MODEL_API_KEY", "KIMI_MODEL_BASE_URL"],
  },
  {
    name: "grok",
    start: async () => startGrokAimock(noop),
    mustClear: ["XAI_BASE_URL"],
    mustReplace: ["GROK_HOME", "XAI_API_KEY"],
  },
  {
    name: "antigravity",
    start: async () => startAntigravityAimock(noop),
    mustClear: ["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
    mustReplace: ["GEMINI_HOME", "GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"],
  },
  {
    name: "factory",
    start: async () => startFactoryAimock(noop),
    mustClear: ["FACTORY_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
    mustReplace: ["HOME", "USERPROFILE"],
  },
  {
    name: "qwen",
    start: async () => startQwenAimock(noop),
    mustClear: ["DASHSCOPE_API_KEY", "QWEN_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
    mustReplace: ["HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  },
  {
    name: "codebuddy",
    start: async () => startCodebuddyAimock(noop),
    mustClear: ["CODEBUDDY_AUTH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
    mustReplace: ["HOME", "CODEBUDDY_API_KEY", "CODEBUDDY_BASE_URL"],
  },
  {
    name: "dsh",
    start: async () => startDshAimock({ configure: noop }),
    mustClear: ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
    mustReplace: ["HOME", "DSH_HOME", "OAR_DSH_AIMOCK_KEY"],
  },
  {
    name: "bottega",
    start: async () => startBottegaAimock(noop),
    mustClear: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"],
    mustReplace: ["BOTTEGA_HOME", "CODEX_HOME", "BOTTEGA_KEY_AIMOCK"],
  },
];

function assertIsolatedOverlay(
  overlay: Readonly<Record<string, string>> | undefined,
  mustClear: readonly string[],
  mustReplace: readonly string[],
): void {
  const merged = sessionEnvironment(overlay, POISONED_HOST);
  for (const key of mustClear) {
    expect(merged[key], `${key} must be cleared`).toBe("");
  }
  for (const key of mustReplace) {
    expect(merged[key], `${key} must be set by aimock`).toBeDefined();
    expect(merged[key], `${key} must not inherit host canary`).not.toBe(HOST_CANARY);
  }
  expect({ noProxy: environmentValue(merged, "NO_PROXY"), hasPath: environmentValue(merged, "PATH") !== undefined }).toEqual({
    noProxy: "*",
    hasPath: true,
  });
}

describe("aimock harness host-environment isolation", () => {
  test.each(LAUNCHERS)("$name isolates competing host auth, cloud-backend, config, and proxy vars", async ({ start, mustClear, mustReplace }) => {
    const fixture = await start();
    try {
      assertIsolatedOverlay(fixture.env, mustClear, mustReplace);
    } finally {
      await fixture.stop();
    }
  });

  test("claude aimock starts from a fresh Claude config home, not the developer's", async () => {
    const fixture = await startClaudeAimock(noop);
    try {
      expect(fixture.env?.HOME).toBe(fixture.env?.CLAUDE_CONFIG_DIR);
      expect(fixture.env?.USERPROFILE).toBe(fixture.env?.HOME);
      expect(fixture.env?.HOME).not.toBe(environmentValue(process.env, "HOME"));
      expect(fixture.env?.HOME).toContain("oar-claude-aimock-");
    } finally {
      await fixture.stop();
    }
  });

  test("opencode aimock OPENCODE_CONFIG_CONTENT stays a valid empty JSON object for systemPrompt injection", async () => {
    const fixture = await startOpencodeAimock(noop);
    try {
      expect(fixture.env.OPENCODE_CONFIG_CONTENT).toBe("{}");
      expect(() => {
        validateOpenCodePrompts({ cwd: process.cwd(), env: fixture.env, systemPrompt: "replace", appendSystemPrompt: "append" });
      }).not.toThrow();
    } finally {
      await fixture.stop();
    }
  });
});
