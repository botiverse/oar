/**
 * OAR_OPENCODE_BIN=/absolute/path/to/opencode pnpm tsx experiments/runtime-version-checks/opencode-tool-search.ts
 * Compare the initial Code Mode prompt, an unsolicited catalog update and an
 * explicit namespace search around a tool replacement. Local provider only.
 */
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { opencodeRuntime } from "../../packages/oar/src/index.js";
import { asRecord, asRecordList, parseJson } from "../../packages/oar/src/shared/json.js";
import { startOpencodeGitFixture } from "../../sea-trial/harness/aimock-acp.js";
import { claudeToolResult } from "../../sea-trial/vendor/support/claude-tools.js";
import { currentTurnSays } from "../../sea-trial/vendor/support/echo-mcp.js";
import { ALPHA, BETA, runToolsListChanged, SERVER } from "../../sea-trial/vendor/support/tools-list-changed.js";

const command = process.env.OAR_OPENCODE_BIN;
assert.ok(command !== undefined && isAbsolute(command), "Set OAR_OPENCODE_BIN to the absolute OpenCode executable path");
const installation = await opencodeRuntime.installation();
assert.ok(installation.kind === "available" && installation.via === "executable" && installation.command === command);
assert.ok(installation.version?.startsWith("opencode v2.") === true);

function execute(id: string, expression: string): { toolCalls: { id: string; name: string; arguments: string }[] } {
  return { toolCalls: [{ id, name: "execute", arguments: JSON.stringify({ code: `return await ${expression};` }) }] };
}

const query = `search({namespace:"${SERVER}"})`;
const alpha = `tools.${SERVER}.${ALPHA}`;
const beta = `tools.${SERVER}.${BETA}`;
const env = await startOpencodeGitFixture(mock => {
  mock.on({ predicate: currentTurnSays(/first turn/u), hasToolResult: false }, execute("before", query));
  mock.on({ toolCallId: "before", hasToolResult: true }, execute("original", `${alpha}()`));
  mock.on({ toolCallId: "original", hasToolResult: true }, { content: "ok" });
  mock.on({ predicate: currentTurnSays(/second turn/u), hasToolResult: false }, execute("after", query));
  mock.on({ toolCallId: "after", hasToolResult: true }, execute("withdrawn", `${alpha}()`));
  mock.on({ toolCallId: "withdrawn", hasToolResult: true }, execute("added", `${beta}()`));
  mock.on({ toolCallId: "added", hasToolResult: true }, { content: "ok" });
});

try {
  const run = await runToolsListChanged(env, async server => {
    const session = await opencodeRuntime.session(installation, { cwd: env.cwd, env: env.env, mcpServers: [server] });
    return session;
  });
  assert.ok(run.connected && run.relisted);
  assert.deepEqual(run.calls, [ALPHA, BETA]);
  const turns = run.turns.map((requests, index) => {
    // Read the first request with tools before search or a forced call can supply the answer.
    const first = requests.map(request => asRecord(request.body)).find(body => asRecordList(body?.tools).length > 0);
    assert.ok(first !== undefined && first !== null);
    const result = claudeToolResult(requests, index === 0 ? "before" : "after");
    assert.ok(typeof result === "string");
    const page = asRecord(parseJson(result));
    assert.equal(page?.remaining, 0);
    const paths = asRecordList(page.items).map(item => item.path);
    assert.deepEqual(paths, [index === 0 ? alpha : beta]);
    return { alphaSignatureInSystem: JSON.stringify(first.system ?? null).includes(`${alpha}()`),
      betaSignatureInMessages: JSON.stringify(first.messages ?? null).includes(`${beta}()`), paths };
  });
  const denied = claudeToolResult(run.turns[1], "withdrawn");
  assert.ok(typeof denied === "string" && denied.includes(`Unknown tool '${SERVER}.${ALPHA}'`));
  assert.equal(claudeToolResult(run.turns[0], "original"), `handled:${ALPHA}`);
  assert.equal(claudeToolResult(run.turns[1], "added"), `handled:${BETA}`);
  console.log(JSON.stringify({ version: installation.version, turns, relisted: run.relisted, calls: run.calls, withdrawnRejected: true }));
} finally {
  await env.stop();
}
