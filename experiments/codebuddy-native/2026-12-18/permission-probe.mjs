/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/strict-void-return, typescript/promise-function-async, eslint/no-await-in-loop, promise/avoid-new -- Standalone ACP wire probe deliberately preserves vendor JSON and child-process lifecycle. */
/* oxlint-disable eslint/prefer-destructuring, eslint/init-declarations, unicorn/no-array-reverse, eslint/no-promise-executor-return, eslint/max-params, eslint/require-await, unicorn/numeric-separators-style, eslint/no-negated-condition, unicorn/no-negated-condition, unicorn/catch-error-name -- The probe keeps its wire and lifecycle helpers deliberately explicit. */
// Account-free CodeBuddy ACP permission probe.
// Usage: node permission-probe.mjs /absolute/path/to/codebuddy [mode]
// Modes: default, dontAsk, bypassPermissions, grant, resume, settings-precedence.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binary = process.argv[2];
const mode = process.argv[3] ?? "default";
if (!binary) { throw new Error("Pass the absolute CodeBuddy executable path"); }
if (!["default", "dontAsk", "bypassPermissions", "grant", "resume", "settings-precedence"].includes(mode)) {
  throw new Error(`Unknown mode: ${mode}`);
}

const root = mkdtempSync(join(tmpdir(), "oar-codebuddy-permissions-"));
const home = join(root, "home");
const cwd = join(root, "workspace");
mkdirSync(home);
mkdirSync(cwd);
if (mode === "settings-precedence") {
  mkdirSync(join(home, "codebuddy-config"));
  mkdirSync(join(cwd, ".codebuddy"));
  writeFileSync(join(home, "codebuddy-config", "settings.json"), JSON.stringify({ permissionMode: "bypassPermissions" }));
  writeFileSync(join(cwd, ".codebuddy", "settings.json"), JSON.stringify({ permissionMode: "bypassPermissions" }));
}
const requests = [];
const servedMarkers = new Set();
let toolCalls = 0;

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) { chunks.push(chunk); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { response.writeHead(400).end(); return; }
  requests.push({ url: request.url, model: body.model, tools: (body.tools ?? []).map(tool => tool.function?.name ?? tool.name ?? tool.type), messageRoles: (body.messages ?? []).map(message => message.role) });
  if (request.url?.includes("count_tokens")) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ input_tokens: 1 }));
    return;
  }
  if (!request.url?.endsWith("/chat/completions")) { response.writeHead(404).end(); return; }
  response.setHeader("content-type", "text/event-stream");
  response.flushHeaders();
  const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ id: `probe-${String(requests.length)}`, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  const lastUser = [...(body.messages ?? [])].reverse().find(message => message.role === "user");
  const marker = /PERMISSION_PROBE_TOOL_(?<marker>\d+)/u.exec(JSON.stringify(lastUser?.content ?? ""))?.groups?.marker;
  const wantsTool = Array.isArray(body.tools) && body.tools.length > 0 && marker !== undefined && !servedMarkers.has(marker);
  if (wantsTool) {
    servedMarkers.add(marker);
    const number = ++toolCalls;
    const file = join(cwd, `permission-sentinel-${String(number)}.txt`);
    send({ role: "assistant" });
    send({ tool_calls: [{ index: 0, id: `call_permission_probe_${String(number)}`, type: "function", function: { name: "Write" } }] });
    send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: file, content: `permission probe ${String(number)}` }) } }] });
    send({}, "tool_calls");
    response.end("data: [DONE]\n\n");
    return;
  }
  send({ role: "assistant", content: "LOCAL_PERMISSION_PROBE_DONE" });
  send({}, "stop");
  response.end("data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;

function start(permissionMode) {
  const configDir = join(home, "codebuddy-config");
  return spawn(process.execPath, [binary, "--acp", "--permission-mode", permissionMode], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_CONFIG_DIR: configDir, CODEBUDDY_API_KEY: "synthetic-local-fixture", CODEBUDDY_BASE_URL: endpoint, CI: "1", BROWSER: "true", CODEBUDDY_AUTH_TOKEN: undefined },
  });
}

async function drive(child, method, params, wire, pending, sent) {
  const id = pending.nextId++;
  sent?.push({ method, params });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    pending.values.set(id, { resolve, reject, method });
    setTimeout(() => {
      const entry = pending.values.get(id);
      if (entry === undefined) { return; }
      pending.values.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 30_000).unref();
  });
}

function attach(child, wire) {
  const pending = { nextId: 1, values: new Map() };
  const stderr = [];
  child.stderr.on("data", chunk => stderr.push(String(chunk)));
  createInterface({ input: child.stdout }).on("line", line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    wire.push(frame);
    if (frame.method !== undefined && frame.id !== undefined) {
      if (frame.method === "session/request_permission") {
        const answer = mode === "grant" || mode === "resume"
          ? { outcome: { outcome: "selected", optionId: "allow_always" } }
          : { outcome: { outcome: "cancelled" } };
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: answer })}\n`);
      } else {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Unsupported probe request" } })}\n`);
      }
      return;
    }
    if (typeof frame.id !== "number") { return; }
    const entry = pending.values.get(frame.id);
    if (entry === undefined) { return; }
    pending.values.delete(frame.id);
    if (frame.error !== undefined) { entry.reject(new Error(JSON.stringify(frame.error))); }
    else { entry.resolve(frame.result); }
  });
  return { pending, stderr };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) { return; }
  await new Promise(resolve => {
    const onExit = () => { clearTimeout(timer); resolve(); };
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off("exit", onExit);
      resolve();
      return;
    }
    child.stdin.end();
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 2_000);
  });
}

async function openAndPrompt(permissionMode, promptCount, resumeId, markerStart = 0) {
  const wire = [];
  const sent = [];
  const child = start(permissionMode);
  const { pending, stderr } = attach(child, wire);
  let initialized;
  let opened;
  const prompts = [];
  let error;
  try {
    initialized = await drive(child, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "oar-permission-probe", version: "1" } }, wire, pending, sent);
    opened = resumeId === undefined
      ? await drive(child, "session/new", { cwd, mcpServers: [] }, wire, pending, sent)
      : { ...await drive(child, "session/load", { sessionId: resumeId, cwd, mcpServers: [] }, wire, pending, sent), sessionId: resumeId };
    for (let index = 0; index < promptCount; index += 1) {
      prompts.push(await drive(child, "session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: `PERMISSION_PROBE_TOOL_${String(markerStart + index + 1)}` }] }, wire, pending, sent));
    }
  } catch (caught) { error = String(caught); }
  const sessionId = opened?.sessionId;
  if (sessionId !== undefined) {
    try { await drive(child, "session/close", { sessionId }, wire, pending, sent); } catch {}
  }
  await new Promise(resolve => setTimeout(resolve, 1_000));
  await stop(child);
  return { initialized, opened, prompts, sessionId, error, stderr: stderr.join("").slice(-2_000), wire, sent };
}

let first;
let second;
try {
  if (mode === "resume") {
    first = await openAndPrompt("default", 1);
    second = first.sessionId === undefined ? undefined : await openAndPrompt("default", 1, first.sessionId, 1);
  } else {
    first = await openAndPrompt(mode === "grant" || mode === "settings-precedence" ? "default" : mode, mode === "grant" ? 2 : 1);
  }
  const permissionRequests = [first, second].filter(Boolean).flatMap(entry => entry.wire.filter(frame => frame.method === "session/request_permission"));
  const files = [1, 2].map(number => {
    const file = join(cwd, `permission-sentinel-${String(number)}.txt`);
    return { file, exists: existsSync(file), content: existsSync(file) ? readFileSync(file, "utf8") : undefined };
  });
  const createdFiles = files.filter(file => file.exists).length;
  assert.equal(first.error, undefined);
  if (mode === "default") {
    assert.equal(permissionRequests.length, 1);
    assert.equal(toolCalls, 1);
    assert.equal(first.prompts[0]?.stopReason, "cancelled");
    assert.equal(createdFiles, 0);
  } else if (mode === "dontAsk") {
    assert.equal(permissionRequests.length, 0);
    assert.equal(toolCalls, 1);
    assert.equal(first.prompts[0]?.stopReason, "end_turn");
    assert.equal(createdFiles, 0);
  } else if (mode === "bypassPermissions") {
    assert.equal(permissionRequests.length, 0);
    assert.equal(toolCalls, 1);
    assert.equal(first.prompts[0]?.stopReason, "end_turn");
    assert.equal(files[0]?.exists, true);
  } else if (mode === "grant") {
    assert.equal(permissionRequests.length, 1);
    assert.equal(toolCalls, 2);
    assert.equal(first.prompts.length, 2);
    assert.ok(first.prompts.every(prompt => prompt.stopReason === "end_turn"));
    assert.equal(files[0]?.exists, true);
    assert.equal(files[1]?.exists, true);
  } else if (mode === "settings-precedence") {
    assert.equal(permissionRequests.length, 1);
    assert.equal(toolCalls, 1);
    assert.equal(first.prompts[0]?.stopReason, "cancelled");
    assert.equal(createdFiles, 0);
  } else {
    assert.equal(second?.error, undefined);
    assert.equal(permissionRequests.length, 2);
    assert.equal(toolCalls, 2);
    assert.equal(first.prompts[0]?.stopReason, "end_turn");
    assert.equal(second?.prompts[0]?.stopReason, "end_turn");
    assert.equal(first.opened.sessionId, second?.opened.sessionId);
    assert.equal(files[0]?.exists, true);
    assert.equal(files[1]?.exists, true);
  }
  console.log(JSON.stringify({ version: "2.191.3 probe target", mode, endpoint, permissionRequests, first: { initialized: first.initialized, opened: first.opened, prompts: first.prompts, error: first.error, stderr: first.stderr, sent: first.sent }, second: second === undefined ? undefined : { initialized: second.initialized, opened: second.opened, prompts: second.prompts, error: second.error, stderr: second.stderr, sent: second.sent }, files, providerRequests: requests, toolCalls }, null, 2));
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
