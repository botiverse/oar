/** Does model listing leave a saved conversation, and does the native clean remove only that one? */
/* oxlint-disable eslint/no-await-in-loop, typescript/promise-function-async -- Listings run in order so each one's conversation is attributable; deadline callbacks return the SDK's promises. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createAcpClient, methods, startAcpProcess, withAcpDeadline } from "../../packages/oar/src/shared/acp/process.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { antigravityRuntime } from "../../packages/oar/src/runtimes/antigravity/index.js";
import { startAntigravityAimock } from "../../sea-trial/harness/aimock-acp.js";

const binary = process.env.OAR_AGY_BIN;
assert.ok(binary !== undefined && path.isAbsolute(binary), "Set OAR_AGY_BIN to an absolute agy CLI path");
const fixture = await startAntigravityAimock((mock) => { mock.onMessage(/[\s\S]*/u, { content: "ok" }); });
const home = fixture.env.HOME;
assert.ok(home !== undefined);
const env = { ...process.env, ...fixture.env };
const conversations = path.join(home, ".gemini", "antigravity-cli", "conversations");
async function saved(): Promise<string[]> {
  const names = await readdir(conversations).catch((): string[] => []);
  return names.filter((name) => name.endsWith(".db")).toSorted();
}

// A conversation the person already has: one prompted turn through native ACP.
const native = startAcpProcess(binary, ["acp", "--dangerously-skip-permissions"], createAcpClient({ name: "oar" })
  .onNotification(methods.client.session.update, () => {}), { cwd: home, env });
const request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
  asRecord(await withAcpDeadline(native, method, 30_000, (options) => native.connection.agent.request(method, params, options))) ?? {};
await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "oar", version: "0.0.0" } });
const created = await request("session/new", { cwd: home, mcpServers: [] });
const kept = String(created.sessionId);
await request("session/prompt", { sessionId: kept, prompt: [{ type: "text", text: "keep me" }] });
native.kill();
await native.exited;

// Reported as 1.5.18 the adapter skips the clean, a control for the same binary.
const rows: unknown[] = [];
for (const version of ["1.5.18", "1.5.19", "1.5.18", "1.5.19"]) {
  const before = await saved();
  const started = performance.now();
  const listed = await antigravityRuntime.listModels({ kind: "available", via: "executable", command: binary, version }, { cwd: home, env: fixture.env });
  const after = await saved();
  rows.push({ version, kind: listed.kind, ms: Math.round(performance.now() - started), added: after.filter((name) => !before.includes(name)).length });
}
const finalSaved = await saved();
console.log(JSON.stringify({
  kept: finalSaved.includes(`${kept}.db`), rows, saved: finalSaved.length,
  nativeList: execFileSync(binary, ["conversations", "list"], { env, cwd: home, encoding: "utf8" }).split("\n")[0],
}, null, 2));
await fixture.stop();
