import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

/**
 * Unit tests start without the developer's own agent credentials, settings and
 * homes, as in CI. A test that needs one of these variables sets it itself.
 */
const AGENT_VARIABLE = /^(?:ANTHROPIC|CLAUDE|CODEX|COPILOT|CURSOR|DASHSCOPE|FACTORY|GEMINI|GOOGLE|GROK|KIMI|MOONSHOT|OPENAI|OPENCODE|PI|QODER|QWEN|XAI)(?:_|CODE$)/u;

for (const name of Object.keys(process.env)) {
  if (AGENT_VARIABLE.test(name.toUpperCase())) { Reflect.deleteProperty(process.env, name); }
}

// Some tests load the real Pi SDK in this process, which would read ~/.pi/agent.
const piHome = mkdtempSync(path.join(tmpdir(), "oar-unit-pi-"));
process.env.PI_CODING_AGENT_DIR = piHome;
afterAll(() => { rmSync(piHome, { recursive: true, force: true }); });
