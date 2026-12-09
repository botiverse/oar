/* oxlint-disable import/max-dependencies -- The test wires the runtime, its scripted provider and the shared MCP fixtures. */
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import type { ChatCompletionRequest, ChatMessage, LLMock } from "@copilotkit/aimock";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { vibeRuntime } from "../../packages/oar/src/runtimes/vibe/index.js";
import { startVibeAimock } from "../harness/vibe-aimock.js";
import { expectAvailable } from "./support/asserts.js";
import { startHttpEcho, stdioEcho } from "./support/echo-mcp.js";

const enabled = process.env.OAR_TEST === "vibe-aimock";

/** The user text of one provider request, which is what these fixtures key on. */
function userText(request: ChatCompletionRequest): string {
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))
    .join("\n");
}

/** A provider error reply in OpenAI's body shape. */
interface ErrorReply {
  readonly status: number;
  readonly error: { readonly type: string; readonly code: string; readonly message: string };
}

/** Every message the runtime sent the provider, in arrival order. */
function conversation(mock: LLMock): readonly ChatMessage[] {
  return mock.getRequests().flatMap((entry) => entry.body?.messages ?? []);
}

/** The MCP server names the agent cached descriptors for, from its own log tree. */
async function descriptorSources(vibeHome: string): Promise<readonly string[]> {
  const root = path.join(vibeHome, "logs", "mcp-descriptors");
  const found: string[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (entries.length === 0) { return; }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        // oxlint-disable-next-line no-await-in-loop -- a small bounded log tree.
        await walk(full);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(await readFile(full, "utf8"));
        const source = typeof parsed === "object" && parsed !== null && "sourceName" in parsed ? parsed.sourceName : undefined;
        if (typeof source === "string") { found.push(source); }
      } catch { /* not a descriptor */ }
    }
  }
  await walk(root);
  return found;
}

/** A scripted tool call at the start of every turn naming `marker`, then text, so the turn ends. */
function scripted(mock: LLMock, marker: string, call: { readonly id: string; readonly name: string; readonly arguments: string }): void {
  mock.on({ predicate: (request) => userText(request).includes(marker) && request.messages.at(-1)?.role === "user" }, { toolCalls: [call] });
  mock.on({ predicate: () => true }, { content: "ok" }, { latency: 20 });
}

test.skipIf(!enabled)("Vibe sends the prompt, applies the model and effort, and reports tokens", async () => {
  const provider = await startVibeAimock();
  let session: Session | undefined = undefined;
  try {
    const installation = await vibeRuntime.installation();
    expectAvailable(installation, "Mistral Vibe");
    const options = { cwd: provider.cwd, env: provider.env, model: "aimock-model", effort: "high" };
    const catalog = await vibeRuntime.listModels(installation, options);
    expect(catalog).toMatchObject({ kind: "ok", models: [{ id: "aimock-model", default: true, effortLevels: ["off", "low", "medium", "high", "max"] }] });
    session = await vibeRuntime.session(installation, options);
    expect(await promptAndWait(session, "hello there", { timeoutMs: 60_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    const usage = session.usage();
    expect(session.model().value).toBe("aimock-model");
    expect(usage.value.total?.output ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(conversation(provider.mock))).toContain("hello there");
    expect(provider.mock.getRequests()[0]?.body?.model).toBe("aimock-model");
    // 3.2.1 accepts any thinking value, so an unlisted one must be refused before the switch.
    await expect(vibeRuntime.session(installation, { ...options, effort: "bogus" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort" });
  } finally {
    await session?.dispose();
    await provider.stop();
  }
}, 180_000);

test.skipIf(!enabled)("a cancel ends the running turn without a failure", async () => {
  const provider = await startVibeAimock((mock) => {
    mock.on({ predicate: (request) => userText(request).includes("slow") }, { content: "ok" }, { latency: 5000 });
    mock.on({ predicate: () => true }, { content: "ok" }, { latency: 20 });
  });
  let session: Session | undefined = undefined;
  try {
    const installation = await vibeRuntime.installation();
    expectAvailable(installation, "Mistral Vibe");
    session = await vibeRuntime.session(installation, { cwd: provider.cwd, env: provider.env });
    const running = session.prompt("slow please");
    await new Promise((resolve) => { setTimeout(resolve, 700); });
    await session.abort();
    const settled = await promptAndWait(session, "MORE", { timeoutMs: 100 }).catch(() => null);
    expect(settled === null || settled.kind !== "ended" || settled.outcome.kind !== "failed").toBe(true);
    const outcome = await running;
    expect(outcome.response.body).toMatchObject({ kind: "accepted" });
    for (let attempt = 0; attempt < 40 && session.status().value.kind !== "idle"; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- polling the runtime's own status.
      await new Promise((resolve) => { setTimeout(resolve, 250); });
    }
    expect(session.status().value.kind).toBe("idle");
    expect(await promptAndWait(session, "after the cancel", { timeoutMs: 60_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
  } finally {
    await session?.dispose();
    await provider.stop();
  }
}, 180_000);

test.skipIf(!enabled)("stdio and http MCP entries attach as the agent discovers them", async () => {
  const http = await startHttpEcho();
  try {
    // stdio: the model's own tool search names the connector.
    const stdioProvider = await startVibeAimock((mock) => {
      scripted(mock, "MCP_PROBE", { id: "search-1", name: "search_tool_functions", arguments: JSON.stringify({ query: "echo mcp server" }) });
    });
    let stdioSession: Session | undefined = undefined;
    try {
      const installation = await vibeRuntime.installation();
      expectAvailable(installation, "Mistral Vibe");
      stdioSession = await vibeRuntime.session(installation, { cwd: stdioProvider.cwd, env: stdioProvider.env, mcpServers: [stdioEcho("stdio-echo")] });
      expect(await promptAndWait(stdioSession, "MCP_PROBE list the echo tools", { timeoutMs: 90_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const toolResults = conversation(stdioProvider.mock)
        .filter((message) => message.role === "tool")
        .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
        .join("\n");
      expect(toolResults).toContain("mcp_stdio_echo.echo");
    } finally {
      await stdioSession?.dispose();
      await stdioProvider.stop();
    }

    // http: the agent records the descriptor it discovered for the entry.
    const httpProvider = await startVibeAimock((mock) => {
      scripted(mock, "MCP_PROBE", { id: "search-1", name: "search_tool_functions", arguments: JSON.stringify({ query: "echo mcp server" }) });
    });
    let httpSession: Session | undefined = undefined;
    try {
      const installation = await vibeRuntime.installation();
      expectAvailable(installation, "Mistral Vibe");
      httpSession = await vibeRuntime.session(installation, { cwd: httpProvider.cwd, env: httpProvider.env, mcpServers: [{ type: "http", name: "http-echo", url: http.url }] });
      expect(await promptAndWait(httpSession, "MCP_PROBE list the echo tools", { timeoutMs: 90_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
      const namesConnector = conversation(httpProvider.mock).some((message) => JSON.stringify(message.content ?? "").includes("mcp_http_echo"));
      // The model sees the connector, and the agent keeps the descriptor it discovered.
      const descriptors = await descriptorSources(httpProvider.vibeHome);
      expect(namesConnector || descriptors.includes("http-echo")).toBe(true);
    } finally {
      await httpSession?.dispose();
      await httpProvider.stop();
    }
  } finally {
    http.stop();
  }
}, 300_000);

test.skipIf(!enabled)("provider failures keep their classes", async () => {
  const cells: readonly { readonly marker: string; readonly reply: ErrorReply; readonly failure: string }[] = [
    { marker: "AUTH_401", reply: { status: 401, error: { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided: aimock." } }, failure: "auth" },
    { marker: "RATE_429", reply: { status: 429, error: { type: "requests", code: "rate_limit_exceeded", message: "Rate limit reached for aimock-model." } }, failure: "rate_limited" },
    { marker: "QUOTA_429", reply: { status: 429, error: { type: "insufficient_quota", code: "insufficient_quota", message: "You exceeded your current quota." } }, failure: "rate_limited" },
    { marker: "SERVER_500", reply: { status: 500, error: { type: "server_error", code: "internal_error", message: "The server had an error." } }, failure: "provider" },
  ];
  for (const cell of cells) {
    const provider = await startVibeAimock((mock) => {
      mock.on({ predicate: (request) => userText(request).includes(cell.marker) }, cell.reply, { latency: 20 });
      mock.on({ predicate: () => true }, { content: "ok" }, { latency: 20 });
    });
    let session: Session | undefined = undefined;
    try {
      const installation = await vibeRuntime.installation();
      expectAvailable(installation, "Mistral Vibe");
      session = await vibeRuntime.session(installation, { cwd: provider.cwd, env: provider.env });
      // oxlint-disable-next-line no-await-in-loop -- one session per failure class keeps the shape attributable.
      const run = await promptAndWait(session, `${cell.marker} please`, { timeoutMs: 90_000 });
      expect(run).toMatchObject({ kind: "ended", outcome: { kind: "failed", failure: cell.failure } });
    } finally {
      await session?.dispose();
      await provider.stop();
    }
  }
}, 300_000);

test.skipIf(!enabled)("a resume continues the saved conversation", async () => {
  const provider = await startVibeAimock();
  let session: Session | undefined = undefined;
  const home = await mkdtemp(path.join(tmpdir(), "oar-vibe-vendor-resume-"));
  try {
    const installation = await vibeRuntime.installation();
    expectAvailable(installation, "Mistral Vibe");
    await mkdir(provider.cwd, { recursive: true });
    session = await vibeRuntime.session(installation, { cwd: provider.cwd, env: provider.env });
    expect(await promptAndWait(session, "REMEMBER_THIS_MARKER", { timeoutMs: 60_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    const id = session.id;
    await session.dispose();
    session = await vibeRuntime.session(installation, { cwd: provider.cwd, env: provider.env, resume: id });
    expect(session.id).toBe(id);
    expect(await promptAndWait(session, "AFTER_RESUME_MARKER", { timeoutMs: 60_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    const replayed = provider.mock.getRequests().map((entry) => entry.body);
    expect(JSON.stringify(replayed.at(-1)?.messages)).toContain("REMEMBER_THIS_MARKER");
    expect(JSON.stringify(replayed.at(-1)?.messages)).toContain("AFTER_RESUME_MARKER");
    // A resume in another directory is refused rather than guessed: session/list names the saved cwd.
    await expect(vibeRuntime.session(installation, { cwd: home, env: provider.env, resume: id })).rejects.toThrow();
  } finally {
    await session?.dispose();
    await provider.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}, 240_000);
