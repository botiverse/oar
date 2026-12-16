/*
 * Does `vibe-acp` let a second prompt into a running turn?
 *
 * The question steering turns on: ACP has no `session/steer`, but several ACP
 * agents (devin, antigravity) steer by accepting another `session/prompt`
 * mid-turn, so the protocol alone does not decide it. This probe asks the real
 * `vibe-acp` three things:
 *
 * 1. what `initialize` advertises;
 * 2. what a prompt sent 400 ms into a turn whose model call is scripted to
 *    take 1500 ms is answered with — and whether the provider ever sees its
 *    text (a steer that was taken shows up in the running turn's next request,
 *    a refusal in neither);
 * 3. what `session/steer` and `turn/steer` answer on the same connection.
 *
 * Runs against aimock with its own `HOME`, `VIBE_HOME` and `XDG_*`, keyring
 * reads off, like `vibe-acp-probe.ts`. No account, no tokens.
 *
 *   pnpm tsx experiments/vibe-acp-steer-probe.ts
 *
 * Result on vibe-acp 3.2.3, Linux x64, 2026-12-16: prompt 2 answers `-31010 A
 * prompt is already running in this session. Wait for it to finish or cancel
 * it, then send your message again.`; the provider received exactly one
 * request, carrying only the first prompt; `session/steer` and `turn/steer`
 * both answer `-32601 Method not found`; `initialize` advertises
 * `sessionCapabilities {list, delete, fork, resume, close}` — no steering
 * surface. Vibe's own app server does steer
 * (`app_server/session/turn/steer`); `vibe-acp` does not forward it.
 */
import { spawn } from "node:child_process";
import type { ChatCompletionRequest } from "@copilotkit/aimock";
import { setTimeout as sleep } from "node:timers/promises";
import { startVibeAimock } from "../sea-trial/harness/vibe-aimock.js";

type Message = Record<string, unknown>;

/** A decoded JSON object, or null for anything else. */
function asRecord(value: unknown): Message | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

function log(...parts: readonly unknown[]): void {
  console.log(...parts);
}

/** One ACP request/response pair as the connection saw it. */
interface Connection {
  readonly send: (id: number, method: string, params: Message) => void;
  /** The answer to `id`, or null when none arrived within `timeoutMs`. */
  readonly waitFor: (id: number, timeoutMs: number) => Promise<Message | null>;
  readonly stderr: () => string;
  readonly stop: () => void;
}

/** A raw ACP client over stdio: newline-delimited JSON-RPC, no OAR session in the way. */
function connect(env: Readonly<Record<string, string>>, cwd: string): Connection {
  const child = spawn(process.env.OAR_VIBE_BIN ?? "vibe-acp", [], { cwd, env: { ...process.env, ...env } });
  const frames: Message[] = [];
  const stderrLog: string[] = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") {
        const parsed = ((): unknown => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })();
        frames.push(asRecord(parsed) ?? { unparsed: line.slice(0, 120) });
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrLog.push(chunk);
  });
  return {
    send: (id, method, params) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    },
    waitFor: async (id, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = frames.find((frame) => frame.id === id);
        if (found !== undefined) {
          return found;
        }
        // oxlint-disable-next-line no-await-in-loop -- polling one bounded wait.
        await sleep(100);
      }
      return null;
    },
    stderr: () => stderrLog.join(""),
    stop: () => {
      child.kill();
    },
  };
}

/** The `user` text of every provider request, in arrival order. */
function providerUserTexts(requests: readonly { readonly body?: ChatCompletionRequest | null }[]): readonly (readonly string[])[] {
  return requests.map((request) => (request.body?.messages ?? [])
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))));
}

const env = await startVibeAimock((mock) => {
  mock.on({ predicate: (request) => request.messages.some((message) => (typeof message.content === "string" ? message.content.includes("slow") : false)) }, { content: "first answer" }, { latency: 1500 });
  mock.on({ predicate: () => true }, { content: "other answer" }, { latency: 80 });
});
const acp = connect(env.env, env.cwd);
try {
  acp.send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  const init = asRecord(await acp.waitFor(1, 30_000));
  log("initialize.agentCapabilities:", JSON.stringify(asRecord(init?.result)?.agentCapabilities ?? init?.error ?? null));

  acp.send(2, "session/new", { cwd: env.cwd, mcpServers: [] });
  const opened = asRecord(await acp.waitFor(2, 30_000));
  const created = asRecord(opened?.result)?.sessionId;
  const sessionId = typeof created === "string" ? created : "";
  if (sessionId === "") {
    throw new Error(`session/new answered no session id: ${JSON.stringify(opened).slice(0, 300)}`);
  }
  log("session/new:", sessionId);

  acp.send(10, "session/prompt", { sessionId, prompt: [{ type: "text", text: "slow first" }] });
  await sleep(400);
  acp.send(11, "session/prompt", { sessionId, prompt: [{ type: "text", text: "STEER-MARKER second" }] });
  const [first, second] = await Promise.all([acp.waitFor(10, 60_000), acp.waitFor(11, 60_000)]);
  log("session/prompt #1 (the running turn):", JSON.stringify(asRecord(first)?.result ?? asRecord(first)?.error ?? null));
  log("session/prompt #2 (mid-turn):", JSON.stringify(asRecord(second)?.result ?? asRecord(second)?.error ?? null));

  const texts = providerUserTexts(env.mock.getRequests());
  log(`provider requests: ${texts.length}`);
  for (const [index, one] of texts.entries()) {
    log(`  request ${index} user text:`, JSON.stringify(one));
  }

  for (const [id, method, params] of [
    [20, "session/steer", { sessionId, input: "STEER-MARKER third" }],
    [21, "turn/steer", { sessionId, message: [{ type: "text", text: "STEER-MARKER fourth" }] }],
  ] as const) {
    acp.send(id, method, params);
    // oxlint-disable-next-line no-await-in-loop -- one bounded wait per method.
    const answer = asRecord(await acp.waitFor(id, 15_000));
    log(`${method}:`, JSON.stringify(answer?.result ?? answer?.error ?? null));
  }
  const stderr = acp.stderr().trim();
  if (stderr !== "") {
    log("stderr:", stderr.slice(0, 400));
  }
} finally {
  acp.stop();
  await env.stop();
}
