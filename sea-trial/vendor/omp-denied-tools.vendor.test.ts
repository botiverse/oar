import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import type { Session, SessionOptions } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock, type OmpAimockEnv } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";
import { stdioEcho } from "./support/echo-mcp.js";

/*
 * SessionOptions.disallowedTools on the real omp: the scripted model calls the
 * tool whatever it is told, so what the tool leaves in the working directory
 * says whether omp ran it.
 */

interface Omp {
  readonly cwd: string;
  readonly home: string;
  /** Open with `options`, send each prompt, wait until `bash` has answered, and give the session back disposed. */
  readonly run: (options: Partial<SessionOptions>, ...prompts: readonly string[]) => Promise<Session>;
  /** The names the scripted calls left in `cwd`, removed for the next run. */
  readonly ran: () => Promise<string[]>;
  /** What each tool answered, by the scripted call's id. */
  readonly answered: (id: string) => string;
}

const TASK = { context: "none", tasks: [{ task: "use bash in a subagent", solutionSpace: "any", name: "One", agent: "task" }] };
const CALLS: readonly (readonly [prompt: string, tool: string, input: object])[] = [
  ["use a subagent", "task", TASK],
  ["use bash in a subagent", "bash", { command: "touch ran-subagent" }],
  ["use bash", "bash", { command: "touch ran-bash" }],
  ["use eval", "eval", { language: "js", code: "return await tool.bash({ command: 'touch ran-eval' })" }],
  ["use write", "write", { path: "ran-write", content: "x" }],
  ["use read", "read", { path: "seed" }],
  ["use mcp", "bash", { command: "mcp__one_echo --text a && touch ran-one; mcp__two_echo --text b && touch ran-two" }],
];

function script(mock: OmpAimockEnv["mock"]): void {
  for (const [prompt, name, input] of CALLS) {
    mock.on({ predicate: (request) => {
      const last = request.messages.at(-1);
      const said = JSON.stringify(last?.content ?? "");
      return last?.role === "user" && said.includes(prompt) && (prompt !== "use bash" || !said.includes("in a subagent"));
    } }, { toolCalls: [{ name, arguments: JSON.stringify(input), id: `call_${name}` }] });
  }
  mock.on({ predicate: () => true }, { content: "answered" });
}

async function withOmp(use: (omp: Omp) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock(script);
  const made = await mkdtemp(path.join(tmpdir(), "oar-omp-denied-cwd-"));
  const cwd = await realpath(made);
  const answered = (id: string): string => {
    const messages = aimock.mock.getRequests().flatMap((entry) => entry.body?.messages ?? []);
    return JSON.stringify(messages.findLast((message) => message.role === "tool" && message.tool_call_id === id)?.content ?? "");
  };
  await writeFile(path.join(cwd, "seed"), "seed-body");
  try {
    await use({
      cwd,
      home: aimock.env.HOME ?? "",
      run: async (options, ...prompts) => {
        const session = await runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, ...options, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
        try {
          for (const prompt of prompts) { expect(await runTurn(session, prompt)).toEqual({ kind: "completed" }); }
          // A subagent works on in the background after the turn that started it.
          await vi.waitFor(() => { expect(answered("call_bash")).not.toBe('""'); }, { timeout: 20_000, interval: 50 });
        } finally { await session.dispose(); }
        return session;
      },
      ran: async () => {
        const files = await readdir(cwd);
        const names = files.filter((name) => name.startsWith("ran-")).toSorted();
        await Promise.all(names.map(async (name) => rm(path.join(cwd, name))));
        return names;
      },
      answered,
    });
  } finally {
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp disallowedTools", () => {
  test("a denied tool does not run on open or on a resume, over the project's allow and beside the user's own deny", async () => {
    await withOmp(async ({ cwd, home, run, ran, answered }) => {
      const user = path.join(home, ".omp", "agent", "config.yml");
      const settings = "tools:\n  approval:\n    read: deny\n";
      await writeFile(user, settings);
      await mkdir(path.join(cwd, ".omp"));
      await writeFile(path.join(cwd, ".omp", "config.yml"), "tools:\n  approval:\n    bash: allow\n");
      const session = await run({ disallowedTools: ["bash"] }, "use bash", "use eval", "use write", "use read");
      expect(await ran()).toEqual(["ran-write"]);
      for (const id of ["call_bash", "call_eval", "call_read"]) { expect(answered(id)).toContain("is blocked by user policy"); }
      await run({ resume: session.id, disallowedTools: ["bash", "write"] }, "use bash", "use write");
      expect(await ran()).toEqual([]);
      await run({ resume: session.id }, "use bash", "use eval", "use write");
      expect(await ran()).toEqual(["ran-bash", "ran-eval", "ran-write"]);
      expect(await readFile(user, "utf8")).toBe(settings);
    });
  }, 90_000);

  test.each([
    { disallowedTools: ["bash"], left: [] },
    { disallowedTools: [], left: ["ran-subagent"] },
  ])("a subagent of a session denied $disallowedTools leaves $left", async ({ disallowedTools, left }) => {
    await withOmp(async ({ run, ran }) => {
      await run({ disallowedTools }, "use a subagent");
      expect(await ran()).toEqual(left);
    });
  }, 90_000);

  test("one tool of a session MCP server is denied by its own name", async () => {
    await withOmp(async ({ run, ran }) => {
      const mcpServers = [stdioEcho("one"), stdioEcho("two")];
      await run({ mcpServers, disallowedTools: ["mcp__one_echo"] }, "use mcp");
      expect(await ran()).toEqual(["ran-two"]);
      await run({ mcpServers }, "use mcp");
      expect(await ran()).toEqual(["ran-one", "ran-two"]);
    });
  }, 90_000);
});
