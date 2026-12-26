import { allRuntimes } from "./runtimes.js";

export const fixtureBackendIds = [
  "opencode-shared", "grok-shared", "mock-shared", "mock-isolated", "mock", "scripted", "claude-aimock",
  "qwen-aimock", "codebuddy-aimock", "dsh-aimock", "factory-aimock", "dim-aimock", "bottega-aimock",
  "bub-aimock", "minimax-code-aimock", "fx-aimock", "vibe-aimock", "oi-aimock", "omp-aimock", "antigravity-aimock",
  "kimi-aimock", "grok-aimock", "opencode-aimock", "qoder-native", "codex-aimock", "pi-durable-aimock",
  "pi-rpc-aimock", "pi-aimock",
] as const;

const fixtureBackendIdSet: ReadonlySet<string> = new Set(fixtureBackendIds);

export function supportedBackendIds(): string[] {
  return [...new Set([...fixtureBackendIds, ...allRuntimes.list().map(runtime => runtime.id)])].toSorted();
}

/** Recognize a selector without starting its fixture or probing its runtime. */
export function isBackendId(target: string): boolean {
  return fixtureBackendIdSet.has(target) || allRuntimes.get(target) !== undefined;
}
