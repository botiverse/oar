import { allRuntimes } from "./runtimes.js";

const fixtureBackendIds: ReadonlySet<string> = new Set([
  "opencode-shared", "grok-shared", "mock-shared", "mock-isolated", "mock", "scripted", "claude-aimock",
  "qwen-aimock", "codebuddy-aimock", "dsh-aimock", "factory-aimock", "dim-aimock", "bottega-aimock",
  "bub-aimock", "minimax-code-aimock", "fx-aimock", "vibe-aimock", "oi-aimock", "antigravity-aimock",
  "kimi-aimock", "grok-aimock", "opencode-aimock", "qoder-native", "codex-aimock", "pi-durable-aimock",
  "pi-rpc-aimock", "pi-aimock",
]);

/** Recognize a selector without starting its fixture or probing its runtime. */
export function isBackendId(target: string): boolean {
  return fixtureBackendIds.has(target) || allRuntimes.get(target) !== undefined;
}
