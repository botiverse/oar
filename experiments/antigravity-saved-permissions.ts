/** Compare a saved rule with a fresh home using the normal OAR ACP launch.
 * OAR_ANTIGRAVITY_BIN=/absolute/path/to/agy pnpm tsx experiments/antigravity-saved-permissions.ts
 * Uses a local provider and a fixed printf command. No account required.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { antigravityRuntime, eventsOf, promptAndWait } from "../packages/oar/src/index.js";
import { asRecord } from "../packages/oar/src/shared/json.js";
import { startAntigravityAimock } from "../sea-trial/harness/aimock-acp.js";

const binary = process.env.OAR_ANTIGRAVITY_BIN;
assert.ok(binary !== undefined && isAbsolute(binary), "Set OAR_ANTIGRAVITY_BIN to the absolute CLI path");
const selected = await antigravityRuntime.installation();
assert.equal(selected.kind, "available");
assert.equal(selected.via, "executable");
assert.equal(selected.command, binary);
const installation = selected;
const command = "printf OAR_PROBE";
const pattern = `command(${command})`;

async function check(rule: "none" | "deny" | "allow"): Promise<void> {
  const fixture = await startAntigravityAimock(mock => {
    mock.on({ predicate: request => JSON.stringify(request.messages).includes("conversation title generator") }, { content: "Title" });
    mock.on({ hasToolResult: true }, { content: "done" });
    // With aimock's default FUNCTION_CALL, agy discards the response before execution.
    mock.onMessage(/COMMAND_PROBE/u, { finishReason: "stop", toolCalls: [{
      id: "probe-call", name: "run_command",
      arguments: JSON.stringify({ CommandLine: command, WaitMsBeforeAsync: 10_000, toolSummary: "Print a marker" }),
    }] });
  });
  try {
    const cwd = fixture.env.HOME;
    assert.ok(cwd !== undefined);
    const file = join(cwd, ".gemini/antigravity-cli/settings.json");
    const settings = asRecord(JSON.parse(await readFile(file, "utf8")));
    assert.ok(settings !== null && settings.permissions === undefined);
    if (rule !== "none") {
      await writeFile(file, JSON.stringify({ ...settings, permissions: { [rule]: [pattern] } }));
    }
    const session = await antigravityRuntime.session(installation, { cwd, env: fixture.env, model: "gemini-3.8-flash" });
    try {
      const turn = await promptAndWait(session, "COMMAND_PROBE", { timeoutMs: 30_000 });
      assert.ok(turn.kind === "ended" && turn.outcome.kind === "completed");
      const events = session.records().flatMap(record => eventsOf(record));
      const starts = events.filter(event => event.kind === "tool_call_started");
      const ends = events.filter(event => event.kind === "tool_call_ended");
      assert.deepEqual(starts.map(event => event.tool), ["run_command"]);
      const [end] = ends;
      assert.ok(ends.length === 1 && end !== undefined && end.callId === starts[0]?.callId);
      const output = end.content?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const denied = end.result === "failed" && output?.endsWith("Matches user-configured deny rule.") === true;
      const executed = end.result === "ok" && end.exitCode === 0 && output?.trimEnd().endsWith("\nOAR_PROBE") === true;
      assert.ok(executed || (rule === "deny" && denied), "Expected command output or an explicit rule denial");
      console.log(JSON.stringify({ version: installation.version, rule, pattern, result: end.result, executed, denied }));
    } finally { await session.dispose(); }
  } finally { await fixture.stop(); }
}

await check("none");
await check("deny");
await check("allow");
