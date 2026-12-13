/**
 * Does replacing an attached HTTP server's tools change what the next
 * request offers in the same process, on resume, or in a new session?
 * OAR_ANTIGRAVITY_BIN=/absolute/path/to/agy pnpm tsx experiments/antigravity-mcp-resume.ts
 * Local Gemini provider, no account. Neither prompts nor replies name a tool.
 */
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { antigravityRuntime, promptAndWait, serveMcpTools, type HostTool, type ServedMcpTools, type Session } from "../packages/oar/src/index.js";
import { asRecord, asRecordList } from "../packages/oar/src/shared/json.js";
import { startAntigravityAimock, type AcpAimockEnv } from "../sea-trial/harness/aimock-acp.js";
import { ALPHA, BETA, SERVER, lastWithTools, loggingProxy } from "../sea-trial/vendor/support/tools-list-changed.js";

const binary = process.env.OAR_ANTIGRAVITY_BIN;
assert.ok(binary !== undefined && isAbsolute(binary), "Set OAR_ANTIGRAVITY_BIN to the absolute CLI path");
const selected = await antigravityRuntime.installation();
assert.equal(selected.kind, "available");
assert.equal(selected.via, "executable");
assert.equal(selected.command, binary);

const installation = selected;
interface Catalog {
  readonly systemNames: readonly string[];
  readonly direct: readonly string[];
  readonly dispatcher: boolean;
}

const tool = (name: string): HostTool => ({
  name, description: "Test catalog entry", inputSchema: { type: "object", properties: {} },
  handler: () => "unused",
});

// Ignore history, title generation and tool results. The CLI can expose a
// direct function per tool or list names next to a single dispatcher.
function catalog(request: unknown): Catalog {
  const body = asRecord(request);
  assert.ok(body !== null, "Missing a provider request with tools");
  const instruction = asRecordList(asRecord(body.systemInstruction)?.parts)
    .flatMap(part => typeof part.text === "string" ? [part.text] : []).join("\n");
  const functions = asRecordList(body.tools).flatMap(group => asRecordList(group.functionDeclarations))
    .flatMap(entry => typeof entry.name === "string" ? [entry.name] : []);
  return {
    systemNames: [ALPHA, BETA].filter(name => instruction.includes(name)),
    direct: functions.filter(name => name === `mcp_${SERVER}_${ALPHA}` || name === `mcp_${SERVER}_${BETA}`),
    dispatcher: functions.includes("call_mcp_tool"),
  };
}

async function compare(fixture: AcpAimockEnv, served: ServedMcpTools, proxy: { url: string; log: readonly string[] }): Promise<void> {
  const cwd = fixture.env.HOME;
  assert.ok(cwd !== undefined);
  const options = { cwd, env: fixture.env, mcpServers: [{ name: SERVER, type: "http" as const, url: proxy.url }] };
  const listCount = (): number => proxy.log.filter(method => method === "tools/list").length;
  type Observation = Catalog & { phase: string; cumulativeLists: number };
  const observe = async (session: Session, phase: string): Promise<Observation> => {
    const from = fixture.raw.length;
    const turn = await promptAndWait(session, `${phase}: reply ok`, { timeoutMs: 30_000 });
    assert.ok(turn.kind === "ended" && turn.outcome.kind === "completed");
    return { phase, cumulativeLists: listCount(), ...catalog(lastWithTools(fixture.raw.slice(from))) };
  };
  const observations: Observation[] = [];
  const original = await antigravityRuntime.session(installation, options);
  try {
    observations.push(await observe(original, "original"));
    assert.ok(listCount() > 0, "CLI did not list the initial tools");
    served.setTools([tool(BETA)]);
    await delay(10_000);
    observations.push(await observe(original, "after replacement"));
  } finally { await original.dispose(); }
  const resumed = await antigravityRuntime.session(installation, { ...options, resume: original.id });
  try {
    assert.equal(resumed.id, original.id);
    observations.push(await observe(resumed, "resumed"));
  } finally { await resumed.dispose(); }
  const fresh = await antigravityRuntime.session(installation, options);
  try {
    assert.notEqual(fresh.id, original.id);
    observations.push(await observe(fresh, "fresh"));
  } finally { await fresh.dispose(); }
  assert.ok(!proxy.log.includes("tools/call"));
  console.log(JSON.stringify({ version: installation.version, observations }));
}

const fixture = await startAntigravityAimock(mock => { mock.on({}, { content: "ok" }); });
try {
  const log: string[] = [];
  const served = await serveMcpTools({ name: SERVER, tools: [tool(ALPHA)] });
  try {
    const proxy = await loggingProxy(served, log);
    try {
      await compare(fixture, served, { url: proxy.url, log });
    } finally { await proxy.close(); }
  } finally { await served.close(); }
} finally { await fixture.stop(); }
