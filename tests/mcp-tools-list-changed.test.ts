import { expect, test } from "vitest";
import { allRuntimes } from "../sea-trial/harness/runtimes.js";

// #399: measured per runtime by sea-trial/vendor/mcp-tools-list-changed.vendor.test.ts.
test("the declarations say how a running session takes a change to an MCP server's tools", () => {
  const declared = Object.fromEntries(allRuntimes.list().map((runtime) => [runtime.id, runtime.mcpToolsListChanged ?? null]));
  expect(declared).toEqual({
    antigravity: "none",
    bottega: null,
    claude: "additions",
    codebuddy: null,
    codex: "none",
    cursor: null,
    devin: null,
    dsh: null,
    factory: null,
    grok: "none",
    kimi: "none",
    muse: null,
    opencode: "full",
    pi: "full",
    qoder: null,
    qwen: null,
    vibe: null,
  });
  // A runtime that takes no mcpServers declares nothing.
  for (const runtime of allRuntimes.list().filter((candidate) => candidate.refusedSessionOptions?.mcpServers !== undefined)) {
    expect(runtime.mcpToolsListChanged, runtime.id).toBeUndefined();
  }
});
