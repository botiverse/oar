import { afterEach, expect, test, vi } from "vitest";
import { claudeSideQuestion } from "../../packages/oar/src/runtimes/claude/side-question.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import type { ExecutableRunner } from "../../packages/oar/src/shared/executable/run.js";

const runExecutable = vi.hoisted(() => vi.fn<ExecutableRunner>());
vi.mock("../../packages/oar/src/shared/executable/run.js", () => ({ runExecutable }));
afterEach(() => { runExecutable.mockReset(); });

const installation = { kind: "available", via: "executable", command: "claude", version: "2.1.337" } as const;
const sessionId = "00000000-0000-4000-8000-000000000001";

/** The fork id OAR passed with `--session-id`. */
function forkOf(args: readonly string[]): string {
  return args[args.indexOf("--session-id") + 1] ?? "";
}

/**
 * Claude 2.1.337 with `verbose: true` in the user's settings: `--print
 * --output-format json` writes every event as one JSON array instead of the
 * single result object, unless the `--settings` flag turns verbose off.
 */
const verboseUser: ExecutableRunner = async (_command, args) => {
  const settings = asRecord(parseJson(args[args.indexOf("--settings") + 1] ?? ""));
  const result = { type: "result", subtype: "success", is_error: false, session_id: forkOf(args), result: "one answer" };
  const stdout = settings?.verbose === false
    ? JSON.stringify(result)
    : JSON.stringify([{ type: "system", subtype: "init", session_id: forkOf(args) }, { type: "assistant", session_id: forkOf(args) }, result]);
  return { ok: true, stdout, stderr: "", exitCode: null };
};

test("a user's verbose setting does not turn the side answer into an event array", async () => {
  runExecutable.mockImplementation(verboseUser);
  await expect(claudeSideQuestion(installation, { sessionId, cwd: "/work", question: "what changed?" })).resolves.toEqual({ kind: "ok", answer: "one answer" });
  const args = runExecutable.mock.calls[0]?.[1] ?? [];
  expect(parseJson(args[args.indexOf("--settings") + 1] ?? "")).toEqual({ disableAllHooks: true, verbose: false });
});

const usage = { input_tokens: 3, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 7 };

/** Claude printing one result: a successful answer for the fork OAR named, with `fields` merged over it. */
function replying(fields: (fork: string) => Record<string, unknown>, ok = true): ExecutableRunner {
  return async (_command, args) => {
    const result = { type: "result", subtype: "success", is_error: false, session_id: forkOf(args), result: "one answer", ...fields(forkOf(args)) };
    // `runExecutable` reports an exit code only for a failed run.
    return { ok, stdout: JSON.stringify(result), stderr: "", exitCode: ok ? null : 1 };
  };
}

async function ask(runner: ExecutableRunner, signal?: AbortSignal): ReturnType<typeof claudeSideQuestion> {
  runExecutable.mockImplementation(runner);
  return claudeSideQuestion(installation, { sessionId, cwd: "/work", question: "what changed?", ...(signal === undefined ? {} : { signal }) });
}

test("an answer carries the fork's main-loop usage, cache reads and writes counted in input", async () => {
  expect(await ask(replying(() => ({ usage, modelUsage: { "claude-sonnet": { inputTokens: 9000, outputTokens: 900 } } })))).toMatchInlineSnapshot(`
    {
      "answer": "one answer",
      "kind": "ok",
      "usage": {
        "cacheRead": 100,
        "cacheWrite": 20,
        "input": 123,
        "output": 7,
      },
    }
  `);
});

test("a failed result attributed to the fork still carries the usage it spent", async () => {
  expect(await ask(replying(() => ({ subtype: "error_during_execution", is_error: true, usage })))).toMatchInlineSnapshot(`
    {
      "kind": "failed",
      "reason": "Claude did not return a successful side answer",
      "usage": {
        "cacheRead": 100,
        "cacheWrite": 20,
        "input": 123,
        "output": 7,
      },
    }
  `);
  expect(await ask(replying(() => ({ subtype: "error_during_execution", is_error: true, usage }), false))).toMatchInlineSnapshot(`
    {
      "kind": "failed",
      "reason": "Claude did not return a successful side answer (exit code 1)",
      "usage": {
        "cacheRead": 100,
        "cacheWrite": 20,
        "input": 123,
        "output": 7,
      },
    }
  `);
});

test("usage is omitted without an attributed result that carries it", async () => {
  expect(await ask(replying(() => ({})))).toMatchInlineSnapshot(`
    {
      "answer": "one answer",
      "kind": "ok",
    }
  `);
  expect(await ask(replying(() => ({ session_id: "00000000-0000-4000-8000-000000000002", usage })))).toMatchInlineSnapshot(`
    {
      "kind": "failed",
      "reason": "Claude returned no answer attributed to the requested fork",
    }
  `);
  expect(await ask(replying(() => ({ type: "assistant", usage })))).toMatchInlineSnapshot(`
    {
      "kind": "failed",
      "reason": "Claude did not return a successful side answer",
    }
  `);
  expect(await ask(async () => ({ ok: false, stdout: "", stderr: "", exitCode: null }))).toMatchInlineSnapshot(`
    {
      "kind": "failed",
      "reason": "Claude did not return a successful side answer",
    }
  `);
});

test("a timeout or an abort still rejects", async () => {
  await expect(ask(async () => ({ ok: false, stdout: "", stderr: "", exitCode: null, diagnostics: { exitCode: null, signal: "SIGTERM", stderr: "", timeoutMs: 60_000 } })))
    .rejects.toMatchObject({ name: "TimeoutError" });
  const controller = new AbortController();
  await expect(ask(async (_command, args) => {
    controller.abort();
    return { ok: false, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: forkOf(args), result: "late", usage }), stderr: "", exitCode: null };
  }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});
