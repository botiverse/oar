/**
 * Does agy acp choose the saved, requested or process cwd?
 * pnpm tsx experiments/antigravity-resume-cwd.ts /absolute/path/to/agy
 * Linux, local scripted Gemini provider. The only generated command is pwd.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createAcpClient, startAcpProcess, withAcpDeadline, type AcpProcess } from "../packages/oar/src/shared/acp/process.js";
import { asRecord, asRecordList, type JsonRecord } from "../packages/oar/src/shared/json.js";
import { startAntigravityAimock, type AcpAimockEnv } from "../sea-trial/harness/aimock-acp.js";

const [command] = process.argv.slice(2);
assert.ok(command !== undefined && isAbsolute(command));
const binary: string = command;
assert.equal(process.platform, "linux", "The command control uses Linux pwd output");

async function provider(): Promise<AcpAimockEnv> {
  let called = false;
  const fixture = await startAntigravityAimock(mock => {
    mock.on({ predicate: () => true }, input => {
      const messages = JSON.stringify(input.messages);
      if (messages.includes("conversation title generator")) { return { content: "Title" }; }
      if (!messages.includes("PROBE_DIRECTORY") || called) { return { content: "ok" }; }
      called = true;
      const args = { CommandLine: "pwd", WaitMsBeforeAsync: 10_000, toolSummary: "Read the working directory" };
      return { finishReason: "stop", toolCalls: [{ id: "pwd", name: "run_command", arguments: JSON.stringify(args) }] };
    });
  });
  return fixture;
}

async function request(native: AcpProcess, method: string, params: JsonRecord): Promise<JsonRecord> {
  const reply = await withAcpDeadline(native, method, 30_000, async options => {
    const result: unknown = await native.connection.agent.request(method, params, options);
    return result;
  });
  return asRecord(reply) ?? {};
}

async function run<T>(fixture: AcpAimockEnv, cwd: string, work: (native: AcpProcess) => Promise<T>): Promise<{ version: string; result: T }> {
  const app = createAcpClient({ name: "cwd-probe" }).onNotification("session/update", () => {});
  const env = { PATH: process.env.PATH, LANG: process.env.LANG, TMPDIR: process.env.TMPDIR, ...fixture.env };
  const native = startAcpProcess(binary, ["acp", "--dangerously-skip-permissions", "--process-per-session"], app, { cwd, env });
  try {
    const init = await request(native, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    const version = asRecord(init.agentInfo)?.version;
    assert.ok(typeof version === "string");
    return { version, result: await work(native) };
  } finally { native.kill(); await native.exited; }
}

async function prompt(native: AcpProcess, sessionId: string, text: string): Promise<void> {
  const reply = await request(native, "session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  assert.equal(reply.stopReason, "end_turn");
}

async function saved(native: AcpProcess, sessionId: string): Promise<unknown> {
  const list = await request(native, "session/list", {});
  return asRecordList(list.sessions).find(row => row.sessionId === sessionId)?.cwd;
}

type Directory = "A" | "B";

function observe(bodies: readonly unknown[], paths: Record<Directory, string>): { reported: Directory[]; pwd: Directory } {
  const which = (value: unknown): Directory => {
    assert.ok(value === paths.A || value === paths.B, "Expected one of the two test directories");
    return value === paths.A ? "A" : "B";
  };
  const prompts = bodies.map(body => asRecord(body)).filter(body => JSON.stringify(body?.contents ?? []).includes("PROBE_DIRECTORY"));
  assert.ok(prompts.length >= 2, "Expected the command request and its result");
  const reported = prompts.map(body => {
    assert.ok(JSON.stringify(body?.contents).includes("SAVE_CWD_MARKER"), "Missing the initial turn");
    const text = asRecordList(asRecord(body?.systemInstruction)?.parts).map(part => part.text).join("\n");
    return which(/Command Working Directory: (?<cwd>[^\n]+)/u.exec(text)?.groups?.cwd);
  });
  const calls = asRecordList(prompts.at(-1)?.contents).flatMap(entry => asRecordList(entry.parts))
    .map(part => asRecord(part.functionResponse)).filter(response => response?.name === "run_command");
  assert.equal(calls.length, 1);
  const output = asRecord(calls[0]?.response)?.output;
  assert.ok(typeof output === "string" && output.includes("Command exited with code 0."));
  return { reported, pwd: which(output.trimEnd().split("\n").at(-1)) };
}

async function measure(method: string, requested: Directory, launch: Directory): Promise<void> {
  const fixture = await provider();
  try {
    const home = fixture.env.HOME;
    assert.ok(home !== undefined);
    const paths = { A: join(home, "original"), B: join(home, "sibling") };
    await Promise.all([mkdir(paths.A), mkdir(paths.B)]);
    const writer = await run(fixture, paths.A, async native => {
      const { sessionId } = await request(native, "session/new", { cwd: paths.A, mcpServers: [] });
      assert.ok(typeof sessionId === "string");
      await prompt(native, sessionId, "SAVE_CWD_MARKER");
      await request(native, "session/close", { sessionId });
      return sessionId;
    });
    const { result: sessionId, version } = writer;
    const mark = fixture.raw.length;
    const reader = await run(fixture, paths[launch], async native => {
      assert.equal(await saved(native, sessionId), paths.A);
      await request(native, method, { sessionId, cwd: paths[requested], mcpServers: [] });
      await prompt(native, sessionId, "PROBE_DIRECTORY");
      await request(native, "session/close", { sessionId });
    });
    assert.equal(reader.version, version);
    const after = await run(fixture, paths.A, async native => {
      const cwd = await saved(native, sessionId);
      assert.ok(cwd === paths.A || cwd === paths.B);
      return cwd === paths.A ? "A" : "B";
    });
    assert.equal(after.version, version);
    const observed = observe(fixture.raw.slice(mark).map(row => row.body), paths);
    console.log(JSON.stringify({ version, method, requested, launch, ...observed, listedAfter: after.result }));
  } finally { await fixture.stop(); }
}

// Save in A every time. Vary the RPC's cwd independently of the ACP launch directory.
async function compare(method: string): Promise<void> {
  await measure(method, "A", "B");
  await measure(method, "B", "B");
  await measure(method, "B", "A");
}

await compare("session/resume");
await compare("session/load");
