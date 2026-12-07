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
  return { ok: true, stdout, stderr: "", exitCode: 0 };
};

test("a user's verbose setting does not turn the side answer into an event array", async () => {
  runExecutable.mockImplementation(verboseUser);
  await expect(claudeSideQuestion(installation, { sessionId, cwd: "/work", question: "what changed?" })).resolves.toBe("one answer");
  const args = runExecutable.mock.calls[0]?.[1] ?? [];
  expect(parseJson(args[args.indexOf("--settings") + 1] ?? "")).toEqual({ disableAllHooks: true, verbose: false });
});
