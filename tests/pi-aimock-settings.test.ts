import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { startPiAimock } from "../sea-trial/harness/aimock.js";

describe("startPiAimock settings isolation", () => {
  const previousAgentDir = process.env.OAR_PI_AGENT_DIR;

  afterEach(() => {
    if (previousAgentDir === undefined) {
      delete process.env.OAR_PI_AGENT_DIR;
    } else {
      process.env.OAR_PI_AGENT_DIR = previousAgentDir;
    }
  });

  test("writes defaultProvider/defaultModel for aimock even without explicit settings", async () => {
    const env = await startPiAimock();
    try {
      const agentDir = process.env.OAR_PI_AGENT_DIR;
      expect(agentDir).toBeDefined();
      const settings: unknown = JSON.parse(await readFile(path.join(agentDir ?? "", "settings.json"), "utf8"));
      expect(settings).toEqual({
        defaultProvider: "aimock",
        defaultModel: "aimock-model",
      });
    } finally {
      await env.stop();
    }
  });

  test("defaults to aimock-thinking when reasoningModel is true and preserves explicit settings overrides", async () => {
    const env = await startPiAimock(undefined, {
      reasoningModel: true,
      settings: { defaultTools: [], defaultModel: "custom-override" },
    });
    try {
      const agentDir = process.env.OAR_PI_AGENT_DIR;
      expect(agentDir).toBeDefined();
      const settings: unknown = JSON.parse(await readFile(path.join(agentDir ?? "", "settings.json"), "utf8"));
      expect(settings).toEqual({
        defaultProvider: "aimock",
        defaultModel: "custom-override",
        defaultTools: [],
      });
    } finally {
      await env.stop();
    }
  });
});
