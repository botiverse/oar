/** Run with OAR_MINIMAX_CODE_BIN set to an absolute mcode launcher. See README.md. */
/* oxlint-disable eslint/no-await-in-loop -- The process exits and permission files are ordered evidence. */
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { asRecord, asRecordList } from "../../packages/oar/src/shared/json.js";
import { startMiniMaxCodeAimock, type MiniMaxCodeAimockEnv } from "../../sea-trial/harness/minimax-code-aimock.js";
import { currentTurnSays } from "../../sea-trial/vendor/support/echo-mcp.js";
import { markerPath, withPeer, type Decision, type Home, type Observation, type Opening } from "./peer.js";

const decisions: readonly Decision[] = ["deny", "cancelled", "abort", "allow-once", "allow-always"];
const markers = ["CONTROL", "FIRST", "OMITTED", "RESUMED", "FRESH"] as const;
type Marker = typeof markers[number];
interface Snapshot { session: string | null; profile: string | null }
interface Scope { tool: string; wildcard: boolean; write: boolean }
interface Step extends Observation {
  id: string;
  after: Snapshot;
  written: boolean;
  changed: { session: boolean; profile: boolean };
}

async function contents(file: string): Promise<string | null> {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") { return null; }
    throw error;
  }
}

function summarize(entries: unknown[]): Scope[] {
  return asRecordList(entries).map(entry => {
    const matcher = asRecord(entry.matcher);
    const pattern = matcher?.pattern;
    return {
      tool: entry.tool_name === "write" || entry.tool_name === "fs" ? entry.tool_name : "other",
      wildcard: typeof pattern === "string" && pattern.replaceAll("\\", "/").endsWith("/.git/**"),
      write: Array.isArray(matcher?.actions) && matcher.actions.includes("write"),
    };
  });
}

/** Summarize only the affected scope. Never print absolute paths, session IDs or raw config. */
function rules(text: string | null): { allow: Scope[]; deny: Scope[] } | null {
  if (text === null) { return null; }
  const record = asRecord(JSON.parse(text));
  assert.ok(record && Array.isArray(record.allow) && Array.isArray(record.deny), "unknown permission file format");
  return { allow: summarize(record.allow), deny: summarize(record.deny) };
}

async function snapshot(home: Home, id: string): Promise<Snapshot> {
  return {
    profile: await contents(path.join(home.data, "permission.json")),
    session: await contents(path.join(home.data, "sessions", id, "permission.json")),
  };
}

async function profile(): Promise<{ fixture: MiniMaxCodeAimockEnv; dispatched: Set<string>; denied: Set<string> }> {
  const dispatched = new Set<string>();
  const denied = new Set<string>();
  const fixture = await startMiniMaxCodeAimock(mock => {
    for (const marker of markers) {
      const matches = currentTurnSays(new RegExp(`MARK_${marker}\\b`, "u"));
      const input = JSON.stringify({ path: markerPath(marker), content: marker });
      const program = { code: `return await tools.write(${input})`, description: "Write a test marker" };
      mock.on({ predicate: request => {
        if (dispatched.has(marker) || request.tools?.some(tool => tool.function.name === "run_code") !== true || !matches(request)) {
          return false;
        }
        dispatched.add(marker);
        return true;
      } }, { toolCalls: [{ id: `call_${marker}`, name: "run_code", arguments: JSON.stringify(program) }] });
    }
    mock.on({ predicate: request => {
      const last = request.messages.at(-1);
      if (last?.role === "tool" && /PTC_PERMISSION_DENIED|permission denied|matched session deny/iu.test(JSON.stringify(last.content))) {
        const callId = asRecord(last)?.tool_call_id;
        if (typeof callId === "string") { denied.add(callId); }
      }
      return true;
    } }, { content: "done" });
  });
  return { fixture, dispatched, denied };
}

async function run(command: string, decision: Decision): Promise<void> {
  const { fixture, dispatched, denied } = await profile();
  try {
    const data = fixture.env.MINIMAX_DATA_DIR;
    assert.ok(data !== undefined && path.isAbsolute(data));
    const home = { data, command, cwd: path.join(data, "workspace") };
    await mkdir(path.join(home.cwd, ".git"), { recursive: true });
    await appendFile(path.join(data, "config.yaml"), "permissionMode: bypassPermissions\n");
    const steps = [];
    const ids = new Map<Marker, string>();
    for (const marker of markers) {
      const resume = marker === "OMITTED" || marker === "RESUMED";
      const ask = marker !== "CONTROL" && marker !== "OMITTED";
      const saved = ids.get("FIRST");
      if (resume) { assert.ok(saved !== undefined); }
      const step = await attempt(home, { resume: resume ? saved : undefined, ask }, {
        marker, decision: marker === "FIRST" ? decision : "deny",
      });
      assert.ok(dispatched.has(marker), `Model never received the expected tool surface for ${marker}`);
      ids.set(marker, step.id);
      const permissionDenied = denied.has(`call_${marker}`);
      if (!step.written && step.stopReason !== "cancelled") {
        assert.ok(permissionDenied, `Missing marker without a provider-visible denial for ${marker}`);
      }
      if (marker === "CONTROL") {
        assert.ok(step.written && step.requests === 0, "full-access control did not write silently");
      }
      if (marker === "FIRST") {
        assert.equal(step.requests, 1, "no initial permission request");
        if (decision === "abort") {
          assert.ok(step.wire.includes("session/cancel"), "missing turn cancellation");
        } else {
          assert.deepEqual(step.wire, ["permission", decision]);
        }
      }
      if (resume) { assert.equal(step.id, saved); }
      if (marker === "FRESH") { assert.notEqual(step.id, saved); }
      steps.push({
        marker, wire: step.wire, written: step.written, permissionDenied, stopReason: step.stopReason,
        changed: step.changed,
        ...(marker === "FIRST" ? { session: rules(step.after.session), profile: rules(step.after.profile) } : {}),
      });
    }
    console.log(JSON.stringify({ decision, steps }));
  } finally {
    await fixture.stop();
  }
}

async function attempt(home: Home, opening: Opening, { marker, decision }: { marker: Marker; decision: Decision }): Promise<Step> {
  const file = path.join(home.cwd, markerPath(marker));
  assert.equal(await contents(file), null);
  const { id, before, observation } = await withPeer(home, opening, async (sessionId, prompt) => ({
    id: sessionId, before: await snapshot(home, sessionId), observation: await prompt({ marker, decision }),
  }));
  const after = await snapshot(home, id);
  const value = await contents(file);
  assert.ok(value === null || value === marker);
  return {
    ...observation, id, after, written: value === marker,
    changed: { session: before.session !== after.session, profile: before.profile !== after.profile },
  };
}

const command = process.env.OAR_MINIMAX_CODE_BIN;
assert.ok(command !== undefined && path.isAbsolute(command), "Set OAR_MINIMAX_CODE_BIN to an absolute path");
const only = process.env.OAR_MINIMAX_DECISION;
assert.ok(only === undefined || decisions.some(value => value === only), "unknown OAR_MINIMAX_DECISION");
for (const decision of decisions) {
  if (only === undefined || decision === only) {
    await run(command, decision);
  }
}
