import { expect, test } from "vitest";
import { allRuntimes } from "../sea-trial/harness/runtimes.js";
import { agyMcpCatalog, offered } from "../sea-trial/vendor/support/tools-list-changed.js";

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
  });
  // A runtime that takes no mcpServers declares nothing.
  for (const runtime of allRuntimes.list().filter((candidate) => candidate.refusedSessionOptions?.mcpServers !== undefined)) {
    expect(runtime.mcpToolsListChanged, runtime.id).toBeUndefined();
  }
});

/** agy 1.6.0's system instruction, cut to its MCP block (the format example, then one section per server). */
function agyRequest(sections: string): unknown {
  const text = ["You are a coding agent.", "<mcp_servers>",
    "Each MCP server has a directory `<appDataDir>/mcp/<serverName>` containing tool schemas.",
    "The following MCP servers and their available tools are listed below, following this format:",
    "```", "# <serverName>", "Eager:", "<toolName>", "Lazy:", "<toolName>", "```",
    sections, "</mcp_servers>", "<subagents>", "# probe", "Lazy:", "oar_probe_beta", "</subagents>"].join("\n");
  return { systemInstruction: { role: "user", parts: [{ text }] }, tools: [{ functionDeclarations: [{ name: "call_mcp_tool" }] }] };
}

test("agy's system-instruction catalog says which probe tools the model is offered", () => {
  expect(agyMcpCatalog(agyRequest("# probe\nLazy:\noar_probe_alpha"))).toEqual(["oar_probe_alpha"]);
  expect(offered(agyRequest("# probe\nLazy:\noar_probe_alpha"))).toEqual(["oar_probe_alpha"]);
  expect(agyMcpCatalog(agyRequest("# other\nEager:\noar_probe_alpha\n# probe\nEager:\noar_probe_beta\nLazy:\noar_probe_alpha"))).toEqual(["oar_probe_alpha", "oar_probe_beta"]);
  // Another server's tool, the fenced format example and a name outside the block are not the probe's.
  expect(agyMcpCatalog(agyRequest("# other\nLazy:\noar_probe_alpha"))).toEqual([]);
  expect(agyMcpCatalog(agyRequest(""))).toEqual([]);
  expect(agyMcpCatalog({ systemInstruction: { parts: [{ text: "# probe\nLazy:\noar_probe_alpha" }] } })).toEqual([]);
  expect(agyMcpCatalog({ contents: [] })).toEqual([]);
});

