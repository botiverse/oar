/*
 * What does Mistral Vibe's ACP server (`vibe-acp`) say on the wire?
 *
 * Default: starts a scripted OpenAI chat provider (aimock), gives Vibe an
 * isolated `VIBE_HOME` whose `config.toml` declares that provider as the
 * active model, then drives `initialize`, `session/new` (with and without a
 * usable provider), turns with and without tool calls and permission
 * requests, `session/set_config_option` with listed and unlisted values, a
 * cancelled turn, a prompt sent while one runs, MCP over stdio and http,
 * scripted provider failures, `/compact`, `session/list`, `session/load`
 * (known id, unknown id, another cwd), `session/resume`, `session/fork`,
 * `session/close`, `session/delete`, and the child process tree, printing
 * every frame as one JSON line. No account, no tokens.
 *
 * With OAR_VIBE_PROBE_REAL=1 the probe keeps the caller's own Vibe
 * configuration (and a VIBE_HOME, if one is set) instead of aimock, so the
 * same frames come from a logged-in install; the aimock-only scenarios
 * (provider failures, `/compact`, permission answers) are skipped.
 *
 *   OAR_VIBE_BIN=/path/to/vibe-acp pnpm tsx experiments/vibe-acp-probe.ts [out.jsonl]
 *
 * OBSERVED (2026-12-09, vibe-acp 3.2.1, Linux x64, aimock): the table in
 * experiments/vibe-acp/README.md, which also records what each answer
 * decided in the adapter.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { LLMock } from "@copilotkit/aimock";

const bin = process.env.OAR_VIBE_BIN ?? "vibe-acp";
const out = process.argv.at(2);
const sink = out === undefined ? null : createWriteStream(out);
const real = process.env.OAR_VIBE_PROBE_REAL === "1";
const echoServer = path.join(import.meta.dirname, "..", "tests", "fixtures", "echo-mcp-server.mjs");

type Message = Record<string, unknown>;
const isRecord = (value: unknown): value is Message => typeof value === "object" && value !== null && !Array.isArray(value);
const asRecord = (value: unknown): Message | null => isRecord(value) ? value : null;

const started = Date.now();
function log(direction: string, frame: unknown): void {
  const line = JSON.stringify({ t: Date.now() - started, direction, frame });
  console.log(line);
  sink?.write(`${line}\n`);
}

/** One scenario per section, so a refusal or timeout never hides the rest. */
async function step(name: string, body: () => Promise<void>): Promise<void> {
  log("note", { scenario: name, phase: "start" });
  const at = performance.now();
  try {
    await body();
    log("note", { scenario: name, phase: "done", elapsedMs: Math.round(performance.now() - at) });
  } catch (error) {
    log("note", { scenario: name, phase: "failed", elapsedMs: Math.round(performance.now() - at), error: error instanceof Error ? error.message : String(error) });
  }
}

const mock = real ? null : new LLMock({ port: 0 });

/** Markers the scripted provider keys on; each one is its own round shape. */
const toolRounds = new Map<string, number>();
function scriptedTurn(marker: string, call: (tools: readonly string[]) => { readonly name: string; readonly args: Message } | null): void {
  mock?.on({ userMessage: new RegExp(marker, "u") }, (request) => {
    const tools = (request.tools ?? []).map((tool) => tool.function.name);
    const rounds = toolRounds.get(marker) ?? 0;
    toolRounds.set(marker, rounds + 1);
    const chosen = rounds === 0 ? call(tools) : null;
    return chosen === null
      ? { content: `${marker} done` }
      : { toolCalls: [{ id: `${marker}-tool`, name: chosen.name, arguments: JSON.stringify(chosen.args) }] };
  });
}

interface ErrorReply {
  readonly status: number;
  readonly error: { readonly type: string; readonly code: string; readonly message: string };
}
function scriptedFailure(marker: string, reply: ErrorReply): void {
  mock?.on({ userMessage: new RegExp(marker, "u") }, reply);
}

if (mock !== null) {
  mock.onMessage(/PROBE_CANCEL_SLOW|PROBE_OVERLAP_SLOW/u, { content: "slow ok" }, { latency: 4000 });
  scriptedTurn("PROBE_TOOL", (tools) => tools.includes("bash") ? { name: "bash", args: { command: "printf PROBE_TOOL_OUTPUT" } } : null);
  scriptedTurn("PROBE_PERMISSION", (tools) => tools.includes("bash") ? { name: "bash", args: { command: "printf PROBE_PERMISSION_OUTPUT" } } : null);
  scriptedTurn("PROBE_TERMINAL", (tools) => tools.includes("bash") ? { name: "bash", args: { command: "printf PROBE_TERMINAL_OUTPUT" } } : null);
  scriptedTurn("PROBE_ENV", (tools) => tools.includes("bash") ? { name: "bash", args: { command: "printenv OAR_VIBE_PROBE_ENV" } } : null);
  scriptedTurn("PROBE_MCP", (tools) => tools.includes("search_tool_functions")
    ? { name: "search_tool_functions", args: { query: "echo mcp server" } }
    : null);
  scriptedFailure("PROBE_401", { status: 401, error: { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided: aimock." } });
  scriptedFailure("PROBE_429", { status: 429, error: { type: "requests", code: "rate_limit_exceeded", message: "Rate limit reached for aimock-model." } });
  scriptedFailure("PROBE_QUOTA", { status: 429, error: { type: "insufficient_quota", code: "insufficient_quota", message: "You exceeded your current quota." } });
  scriptedFailure("PROBE_500", { status: 500, error: { type: "server_error", code: "internal_error", message: "The server had an error." } });
  scriptedFailure("PROBE_529", { status: 529, error: { type: "overloaded_error", code: "overloaded", message: "Overloaded." } });
  mock.onMessage(/^(?![^]*PROBE_)/u, { content: "ok" }, { latency: 80 });
  await mock.start();
}

const root = await mkdtemp(path.join(tmpdir(), "oar-vibe-probe-"));
const work = path.join(root, "work");
const other = path.join(root, "other");
await mkdir(work, { recursive: true });
await mkdir(other, { recursive: true });

/** A `config.toml` naming one generic OpenAI-compatible provider. */
function configText(options: { readonly apiKeyEnvVar?: string | null; readonly approvalPolicy?: string } = {}): string {
  if (mock === null) { throw new Error("the aimock recipes need a mock server"); }
  const apiKey = options.apiKeyEnvVar === null ? [] : [`api_key_env_var = "${options.apiKeyEnvVar ?? "AIMOCK_API_KEY"}"`];
  return [
    'active_model = "aimock-model"',
    "enable_telemetry = false",
    "enable_update_checks = false",
    "enable_model_catalog = false",
    "enable_builtin_models = false",
    "api_retry_max_elapsed_time = 0.1",
    `default_approval_policy = "${options.approvalPolicy ?? "auto-approve"}"`,
    "",
    "[session_logging]",
    "enabled = true",
    "generate_titles = false",
    "",
    "[[providers]]",
    'name = "aimock"',
    `api_base = "${mock.url}/v1"`,
    'api_style = "openai"',
    'backend = "generic"',
    ...apiKey,
    "",
    "[models.aimock-model]",
    'name = "aimock-model"',
    'provider = "aimock"',
    'alias = "aimock-model"',
    'display_name = "aimock"',
    "",
  ].join("\n");
}

interface Sandbox {
  /** Isolated `HOME`; Vibe's state and logs live under `vibeHome`. */
  readonly home: string;
  /** The directory `VIBE_HOME` names: Vibe's state directory itself, not its parent. */
  readonly vibeHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}

/** An isolated `HOME`, `VIBE_HOME` and `XDG_*`, optionally with a config. */
async function sandbox(name: string, config: string | null, extraEnv: Readonly<Record<string, string>> = {}): Promise<Sandbox> {
  const home = path.join(root, `${name}-home`);
  const vibeHome = path.join(root, `${name}-vibe`);
  await mkdir(home, { recursive: true });
  await mkdir(vibeHome, { recursive: true });
  if (config !== null) { await writeFile(path.join(vibeHome, "config.toml"), config); }
  const cwd = path.join(root, `${name}-work`);
  await mkdir(cwd, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    VIBE_HOME: vibeHome,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    NO_COLOR: "1",
    ...extraEnv,
  };
  delete env.MISTRAL_API_KEY;
  return { home, vibeHome, env, cwd };
}

interface ConnectionOptions {
  /** Advertise ACP's `terminal` capability, so Vibe may forward commands to the client. */
  readonly terminal?: boolean;
  /** What the probe answers a `session/request_permission`: the widest allow, or a cancel. */
  readonly permission?: "allow" | "cancel";
}

interface Connection {
  readonly label: string;
  readonly pid: number | undefined;
  readonly request: (method: string, params: unknown, timeoutMs?: number) => Promise<Message>;
  readonly notify: (method: string, params: unknown) => void;
  /** Child pids from `/proc/<pid>/task/<pid>/children` (Linux), or `[]`. */
  readonly children: () => Promise<readonly number[]>;
  readonly close: () => Promise<number | null>;
}

/** One `vibe-acp` process (no arguments: ACP over stdio) with its own request ids. */
function connect(label: string, sandboxed: Sandbox, options: ConnectionOptions = {}): Connection {
  const child = spawn(bin, [], { cwd: sandboxed.cwd, env: sandboxed.env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk: Buffer) => { log(`${label} stderr`, chunk.toString().trim()); });
  child.on("exit", (code, signal) => { log(`${label} exit`, { code, signal }); });
  let nextId = 1;
  const pending = new Map<number, (message: Message) => void>();
  const send = (message: Message): void => {
    log(`${label} out`, message);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: unknown, body: Message): void => {
    send({ jsonrpc: "2.0", id, ...body });
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: Message | null = null;
    try { message = asRecord(JSON.parse(line)); } catch { log(`${label} in-text`, line); return; }
    if (message === null) { log(`${label} in-text`, line); return; }
    log(`${label} in`, message);
    if (typeof message.id === "number" && message.method === undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (typeof message.method !== "string" || message.id === undefined) { return; }
    const params = asRecord(message.params) ?? {};
    if (message.method === "session/request_permission") {
      const offered = Array.isArray(params.options) ? params.options.map(asRecord).filter((entry): entry is Message => entry !== null) : [];
      const widest = offered.find((entry) => entry.kind === "allow_always") ?? offered.find((entry) => entry.kind === "allow_once");
      reply(message.id, options.permission === "cancel" || widest === undefined
        ? { result: { outcome: { outcome: "cancelled" } } }
        : { result: { outcome: { outcome: "selected", optionId: widest.optionId } } });
      return;
    }
    if (message.method === "terminal/create") { reply(message.id, { result: { terminalId: "probe-terminal" } }); return; }
    if (message.method === "terminal/output") { reply(message.id, { result: { output: "PROBE_TERMINAL_OUTPUT\n", truncated: false } }); return; }
    if (message.method === "terminal/wait_for_exit") { reply(message.id, { result: { exitCode: 0 } }); return; }
    if (message.method === "terminal/kill" || message.method === "terminal/release") { reply(message.id, { result: {} }); return; }
    reply(message.id, { error: { code: -32_601, message: "not supported by probe" } });
  });
  const request = async (method: string, params: unknown, timeoutMs = 60_000): Promise<Message> => {
    if (child.exitCode !== null) { return { noProcess: method }; }
    const id = nextId++;
    const { promise, resolve } = Promise.withResolvers<Message>();
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
    const answer = await Promise.race([promise, sleep(timeoutMs, null)]);
    pending.delete(id);
    return answer ?? { timeout: method };
  };
  const children = async (): Promise<readonly number[]> => {
    if (child.pid === undefined) { return []; }
    try {
      const text = await readFile(`/proc/${String(child.pid)}/task/${String(child.pid)}/children`, "utf8");
      return text.trim().split(/\s+/u).filter((entry) => entry !== "").map(Number);
    } catch { return []; }
  };
  let closed = false;
  const close = async (): Promise<number | null> => {
    if (closed) { return child.exitCode; }
    closed = true;
    child.stdin.end();
    await Promise.race([once(child, "exit"), sleep(8000)]);
    const code = child.exitCode;
    if (code === null) { child.kill("SIGKILL"); }
    return code;
  };
  return { label, pid: child.pid, request, notify: (method, params) => { send({ jsonrpc: "2.0", method, params }); }, children, close };
}

const initializeParams = (options: ConnectionOptions): Message => ({
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: options.terminal === true,
  },
});

const text = (value: string): readonly Message[] => [{ type: "text", text: value }];

/** Byte-for-byte `--version` / `--help`, which the installation probe reads. */
async function capture(args: readonly string[]): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  const child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => { stdout.push(chunk); });
  child.stderr.on("data", (chunk: Buffer) => { stderr.push(chunk); });
  await once(child, "exit");
  return { code: child.exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}

interface Opened {
  readonly connection: Connection;
  readonly sessionId: string;
  readonly response: Message;
}

/** initialize + session/new on a fresh process, with the timings the adapter needs. */
async function open(label: string, sandboxed: Sandbox, options: ConnectionOptions = {}): Promise<Opened> {
  const connection = connect(label, sandboxed, options);
  const initializedAt = performance.now();
  const initialized = await connection.request("initialize", initializeParams(options));
  log("note", { step: "initialize", ms: Math.round(performance.now() - initializedAt), answer: initialized.result ?? initialized.error });
  const at = performance.now();
  const created = await connection.request("session/new", { cwd: sandboxed.cwd, mcpServers: [] });
  log("note", { step: "session/new", ms: Math.round(performance.now() - at), answer: created.result ?? created.error });
  const sessionId = asRecord(created.result)?.sessionId;
  return { connection, sessionId: typeof sessionId === "string" ? sessionId : "", response: asRecord(created.result) ?? {} };
}

/** The tool results the runtime fed back to the model, from aimock's journal. */
function toolResults(): readonly string[] {
  return (mock?.getRequests() ?? []).flatMap((entry) => (entry.body?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? null)));
}

/** Long enough for a scripted slow turn plus the agent's own overhead. */
const PROMPT_TIMEOUT_MS = 120_000;

async function prompt(connection: Connection, sessionId: string, value: string): Promise<Message> {
  const at = performance.now();
  const answer = await connection.request("session/prompt", { sessionId, prompt: text(value) }, PROMPT_TIMEOUT_MS);
  log("note", { step: "session/prompt", input: value, ms: Math.round(performance.now() - at), answer: answer.result ?? answer.error });
  return answer;
}

await step("binaries", async () => {
  const version = await capture(["--version"]);
  log("note", { binary: "--version", ...version });
  const help = await capture(["--help"]);
  log("note", { binary: "--help", ...help });
});

await step("state-directory", async () => {
  // VIBE_HOME names the state directory itself; a `config.toml` one level
  // deeper (VIBE_HOME/.vibe) must therefore be ignored and leave the agent
  // without a provider.
  const nested = await sandbox("nested", null);
  await mkdir(path.join(nested.vibeHome, ".vibe"), { recursive: true });
  await writeFile(path.join(nested.vibeHome, ".vibe", "config.toml"), configText());
  const connection = connect("nested", nested);
  try {
    await connection.request("initialize", initializeParams({}));
    log("note", { nested: await connection.request("session/new", { cwd: nested.cwd, mcpServers: [] }) });
  } finally {
    await connection.close();
  }
});

await step("logged-out", async () => {
  const bare = await sandbox("logged-out", null);
  const connection = connect("logged-out", bare);
  try {
    const initialized = await connection.request("initialize", initializeParams({}));
    log("note", { "logged-out initialize": initialized.result ?? initialized.error });
    log("note", { "logged-out session/new": await connection.request("session/new", { cwd: bare.cwd, mcpServers: [] }) });
    log("note", { "logged-out session/list": await connection.request("session/list", {}) });
    log("note", { "auth/status": await connection.request("auth/status", {}) });
  } finally {
    await connection.close();
  }
});

await step("aimock-recipes", async () => {
  const withKey = await sandbox("aimock-key", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("aimock-key", withKey);
  try {
    const options = Array.isArray(opened.response.configOptions) ? opened.response.configOptions.map(asRecord).filter((entry): entry is Message => entry !== null) : [];
    log("note", {
      "session/new modes": opened.response.modes,
      "configOptions": options.map((option) => ({ id: option.id, category: option.category, currentValue: option.currentValue, values: Array.isArray(option.options) ? option.options.map((value) => asRecord(value)?.value) : [] })),
      // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP metadata envelope.
      "field_meta": opened.response._meta,
    });
    await prompt(opened.connection, opened.sessionId, "say ok");

    // No `api_key_env_var` and no key in the environment: the generic
    // provider needs no credential at all.
    const noKey = await sandbox("aimock-no-key", configText({ apiKeyEnvVar: null }));
    const bare = await open("aimock-no-key", noKey);
    try { await prompt(bare.connection, bare.sessionId, "say ok without a key"); }
    finally { await bare.connection.close(); }
  } finally {
    await opened.connection.close();
  }
});

await step("model-and-thinking", async () => {
  const sandboxed = await sandbox("model", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("model", sandboxed);
  const { connection, sessionId } = opened;
  try {
    await prompt(connection, sessionId, "say ok");
    const current = (Array.isArray(opened.response.configOptions) ? opened.response.configOptions.map(asRecord) : [])
      .find((option) => option?.id === "model")?.currentValue;
    log("note", { "model currentValue": current });
    log("note", { "set_config_option model listed": await connection.request("session/set_config_option", { sessionId, configId: "model", value: current }) });
    log("note", { "set_config_option model unlisted": await connection.request("session/set_config_option", { sessionId, configId: "model", value: "not-a-model" }) });
    log("note", { "set_config_option thinking high": await connection.request("session/set_config_option", { sessionId, configId: "thinking", value: "high" }) });
    log("note", { "set_config_option thinking bogus": await connection.request("session/set_config_option", { sessionId, configId: "thinking", value: "bogus" }) });
    log("note", { "set_config_option mode ask": await connection.request("session/set_config_option", { sessionId, configId: "mode", value: "ask" }) });
    log("note", { "set_config_option unknown id": await connection.request("session/set_config_option", { sessionId, configId: "nope", value: "x" }) });
    log("note", { "session/set_model": await connection.request("session/set_model", { sessionId, modelId: "not-a-model" }) });
    log("note", { "session/set_mode auto-approve": await connection.request("session/set_mode", { sessionId, modeId: "auto-approve" }) });
    await prompt(connection, sessionId, "say ok after thinking high");
  } finally {
    await connection.close();
  }
});

await step("tool-turn", async () => {
  const sandboxed = await sandbox("tool", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("tool", sandboxed);
  try {
    mock?.clearRequests();
    await prompt(opened.connection, opened.sessionId, "PROBE_TOOL run it");
    log("note", {
      "provider tools": (mock?.getRequests()[0]?.body?.tools ?? []).map((tool) => tool.function.name),
      "tool results": toolResults(),
    });
  } finally {
    await opened.connection.close();
  }
});

await step("permission", async () => {
  const ask = await sandbox("permission", configText({ approvalPolicy: "ask" }), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("permission", ask);
  try {
    await prompt(opened.connection, opened.sessionId, "PROBE_PERMISSION run it");
    log("note", { "permission granted tool results": toolResults() });
  } finally {
    await opened.connection.close();
  }
  const denied = await sandbox("permission-cancel", configText({ approvalPolicy: "ask" }), { AIMOCK_API_KEY: "aimock" });
  const cancelled = await open("permission-cancel", denied, { permission: "cancel" });
  try {
    await prompt(cancelled.connection, cancelled.sessionId, "PROBE_PERMISSION run it");
    log("note", { "permission cancelled tool results": toolResults() });
  } finally {
    await cancelled.connection.close();
  }
});

await step("terminal-capability", async () => {
  const sandboxed = await sandbox("terminal", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("terminal", sandboxed, { terminal: true });
  try {
    await prompt(opened.connection, opened.sessionId, "PROBE_TERMINAL run it");
    log("note", { "terminal tool results": toolResults() });
  } finally {
    await opened.connection.close();
  }
});

await step("cancel-and-overlap", async () => {
  const sandboxed = await sandbox("cancel", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("cancel", sandboxed);
  const { connection, sessionId } = opened;
  try {
    const running = prompt(connection, sessionId, "PROBE_CANCEL_SLOW please");
    await sleep(700);
    const at = performance.now();
    connection.notify("session/cancel", { sessionId });
    log("note", { "cancel sent at ms": Date.now() - started });
    log("note", { "cancel answer": await running, "cancel settle ms": Math.round(performance.now() - at) });

    const second = prompt(connection, sessionId, "PROBE_OVERLAP_SLOW please");
    await sleep(400);
    log("note", { "overlapping prompt": await connection.request("session/prompt", { sessionId, prompt: text("overlap") }, 30_000) });
    log("note", { "running answer": await second });
  } finally {
    await connection.close();
  }
});

await step("persistence", async () => {
  const sandboxed = await sandbox("persist", configText(), { AIMOCK_API_KEY: "aimock" });
  const first = await open("persist-a", sandboxed);
  const { sessionId } = first;
  await prompt(first.connection, sessionId, "remember this");
  log("note", { "first exit code": await first.connection.close() });

  const second = connect("persist-b", sandboxed);
  try {
    await second.request("initialize", initializeParams({}));
    const listed = await second.request("session/list", {});
    log("note", { "session/list after new": listed.result ?? listed.error });

    const at = performance.now();
    const loaded = await second.request("session/load", { sessionId, cwd: sandboxed.cwd, mcpServers: [] }, 90_000);
    log("note", { "session/load known": loaded.result ?? loaded.error, ms: Math.round(performance.now() - at) });
    log("note", { "load known then prompt": await prompt(second, sessionId, "after load") });
    log("note", { "session/load unknown": await second.request("session/load", { sessionId: "does-not-exist", cwd: sandboxed.cwd, mcpServers: [] }, 30_000) });
    log("note", { "session/load other cwd": await second.request("session/load", { sessionId, cwd: other, mcpServers: [] }, 30_000) });
    log("note", { "session/resume known": await second.request("session/resume", { sessionId, cwd: sandboxed.cwd, mcpServers: [] }, 30_000) });
    log("note", { "session/fork": await second.request("session/fork", { sessionId, cwd: sandboxed.cwd, mcpServers: [] }, 60_000) });
    log("note", { "session/close": await second.request("session/close", { sessionId }, 30_000) });
    log("note", { "session/load after close": await second.request("session/load", { sessionId, cwd: sandboxed.cwd, mcpServers: [] }, 30_000) });
    log("note", { "session/delete": await second.request("session/delete", { sessionId }, 30_000) });
    log("note", { "session/list after delete": await second.request("session/list", {}) });
  } finally {
    await second.close();
  }
});

await step("mcp", async () => {
  const httpServer = spawn(process.execPath, [echoServer, "--http"], { stdio: ["ignore", "pipe", "pipe"] });
  const lines = createInterface({ input: httpServer.stdout });
  // oxlint-disable-next-line promise/avoid-new -- Read one line from a child process.
  const url = await new Promise<string>((resolve, reject) => {
    lines.on("line", (line) => { if (line.startsWith("listening ")) { resolve(line.slice("listening ".length).trim()); } });
    setTimeout(() => { reject(new Error("the echo MCP http server never printed its url")); }, 10_000);
  });
  const sandboxed = await sandbox("mcp", configText(), { AIMOCK_API_KEY: "aimock" });
  const connection = connect("mcp", sandboxed);
  try {
    await connection.request("initialize", initializeParams({}));
    const created = await connection.request("session/new", {
      cwd: sandboxed.cwd,
      mcpServers: [
        { name: "stdio-echo", command: process.execPath, args: [echoServer], env: [{ name: "OAR_ECHO_TOKEN", value: "stdio-token" }] },
        { type: "http", name: "http-echo", url, headers: [{ name: "Authorization", value: "Bearer http-token" }] },
      ],
    }, 90_000);
    log("note", { "session/new with mcp": created.result ?? created.error });
    const sessionId = asRecord(created.result)?.sessionId;
    if (typeof sessionId === "string") {
      mock?.clearRequests();
      await prompt(connection, sessionId, "PROBE_MCP use the echo tool");
      log("note", { "mcp tool search": toolResults() });
    }
  } finally {
    await connection.close();
    httpServer.kill("SIGKILL");
  }
});

await step("failures", async () => {
  // One fresh session per failure: Vibe marks the credential rejected after a
  // 401 and answers every later turn from that state, which would hide the
  // shape of the other statuses.
  async function failWith(marker: string): Promise<void> {
    const sandboxed = await sandbox(`failure-${marker}`, configText(), { AIMOCK_API_KEY: "aimock" });
    const opened = await open(`failure-${marker}`, sandboxed);
    try {
      await prompt(opened.connection, opened.sessionId, `${marker} please`);
    } finally {
      await opened.connection.close();
    }
  }
  const markers = ["PROBE_401", "PROBE_429", "PROBE_QUOTA", "PROBE_500", "PROBE_529"];
  // oxlint-disable-next-line unicorn/no-array-callback-reference -- One session per marker.
  await Promise.all(markers.map(failWith));
});

await step("compaction", async () => {
  const sandboxed = await sandbox("compact", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("compact", sandboxed);
  try {
    await prompt(opened.connection, opened.sessionId, "first turn");
    await prompt(opened.connection, opened.sessionId, "/compact");
  } finally {
    await opened.connection.close();
  }
});

await step("environment", async () => {
  const sandboxed = await sandbox("env", configText(), { AIMOCK_API_KEY: "aimock", OAR_VIBE_PROBE_ENV: "reached-the-tool" });
  const opened = await open("env", sandboxed);
  try {
    await prompt(opened.connection, opened.sessionId, "PROBE_ENV check it");
    log("note", { "environment tool results": toolResults() });
  } finally {
    await opened.connection.close();
  }
});

await step("topology", async () => {
  const sandboxed = await sandbox("topology", configText(), { AIMOCK_API_KEY: "aimock" });
  const opened = await open("topology", sandboxed);
  const { connection } = opened;
  try {
    await prompt(connection, opened.sessionId, "say ok");
    const during = await connection.children();
    log("note", { "children during": during });
    const code = await connection.close();
    const alive = await Promise.all(during.map(async (pid) => {
      try { await readFile(`/proc/${String(pid)}/stat`, "utf8"); return pid; } catch { return null; }
    }));
    const survivors = alive.filter((pid): pid is number => pid !== null);
    log("note", { "exit code": code, "children after exit": survivors });
  } finally {
    await connection.close();
  }
});

await mock?.stop();
sink?.end();
try {
  await rm(root, { recursive: true, force: true });
} catch (error) {
  // Vibe writes its plugin packages read-only; a leftover temp tree is not a
  // probe failure.
  log("note", { cleanup: root, error: error instanceof Error ? error.message : String(error) });
}
