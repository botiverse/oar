/* oxlint-disable import/prefer-default-export -- Materialized by the host for the native MCP client. */
import { writeFile } from "node:fs/promises";

export async function writeElicitationRelay(modulePath: string, socketPath: string, authorization: string): Promise<void> {
  const config = `const { socketPath, authorization } = ${JSON.stringify({ socketPath, authorization })};\n`;
  await writeFile(modulePath, config + elicitationStdioSource, { flag: "wx", mode: 0o600 });
}

/** The runtime starts this module in the server's own cwd and environment.
 * Only elicitation travels over the private socket. The real server stays
 * a child of the runtime and all other MCP traffic stays on stdio. */
const elicitationStdioSource = String.raw`import { spawn } from "node:child_process";
import { request } from "node:http";
import { createInterface } from "node:readline";

function spawnChecked(start) {
  try { return start(); }
  catch { throw new Error("Could not start MCP server"); }
}

const [, , command, ...args] = process.argv;
const child = spawnChecked(() => spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true }));
const prompts = new Map();
const calls = new Set();
let stopping = false;

function withdraw(id) {
  const pending = prompts.get(id);
  if (!pending) return false;
  prompts.delete(id);
  pending.destroy();
  return true;
}

function stop() {
  if (stopping) return;
  stopping = true;
  for (const id of prompts.keys()) withdraw(id);
  process.stdin.destroy();
  child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null) return;
  setTimeout(() => child.kill("SIGTERM"), 300).unref();
  setTimeout(() => child.kill("SIGKILL"), 1500).unref();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.stdin.once("error", stop);
process.stdout.once("error", stop);
child.stdin.once("error", stop);
child.stdout.once("error", stop);
child.once("error", () => { process.exitCode = 1; stop(); });
child.once("close", (code) => { process.exitCode = code ?? 1; stop(); });

function write(from, to, line) {
  if (!to.write(line + "\n")) {
    from.pause();
    to.once("drain", () => from.resume());
  }
}

function ask(id, line) {
  withdraw(id);
  if (!calls.size) {
    write(process.stdin, child.stdin, JSON.stringify({ jsonrpc: "2.0", id, result: { action: "decline" } }));
    return;
  }
  const pending = request({ socketPath, method: "POST", agent: false, headers: { authorization } });
  prompts.set(id, pending);
  const finish = (result = { action: "decline" }) => {
    if (prompts.get(id) !== pending || stopping) return;
    prompts.delete(id);
    write(process.stdin, child.stdin, JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
  pending.once("error", () => finish());
  pending.once("response", response => {
    let text = "";
    response.setEncoding("utf8");
    response.on("data", chunk => { text += chunk; });
    response.once("error", () => finish());
    response.once("end", () => {
      const result = parse(text);
      finish(result ?? undefined);
    });
  });
  pending.end(line);
}

function settled(id) {
  if (calls.delete(id) && !calls.size) {
    for (const key of prompts.keys()) withdraw(key);
  }
}

function parse(line) {
  try { return JSON.parse(line); }
  catch { return null; }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.once("error", stop);
input.once("close", stop);
input.on("line", line => {
  if (stopping) return;
  const msg = parse(line);
  if (msg?.method === "initialize" && msg.params && typeof msg.params === "object") {
    const caps = msg.params.capabilities ?? {};
    msg.params.capabilities = { ...caps, elicitation: { form: {}, url: {} } };
    line = JSON.stringify(msg);
  }
  if (msg?.method === "notifications/cancelled") settled(msg.params?.requestId);
  if (msg?.method && msg.id !== undefined) calls.add(msg.id);
  write(process.stdin, child.stdin, line);
});

const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
output.once("error", stop);
output.on("line", line => {
  if (stopping) return;
  const msg = parse(line);
  if (msg?.method === "notifications/cancelled" && withdraw(msg.params?.requestId)) return;
  if (msg?.method && msg.id !== undefined) {
    if (msg.method === "elicitation/create") {
      ask(msg.id, line);
      return;
    }
    withdraw(msg.id);
  }
  if (msg && !msg.method && msg.id !== undefined) settled(msg.id);
  write(child.stdout, process.stdout, line);
});`;
