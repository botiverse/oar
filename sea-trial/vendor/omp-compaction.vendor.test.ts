import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMock } from "@copilotkit/aimock";
import { describe, expect, test, vi } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import { eventsOf, type Session } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";

const FILL = `fill the context ${"alpha beta gamma ".repeat(3000)}`;
const events = (session: Session): ReturnType<typeof eventsOf> => session.records().flatMap((record) => eventsOf(record));
const compact = async (session: Session): Promise<unknown> => session.compact?.({ timeoutMs: 20_000 });

/** Real omp that summarizes only when asked, by a model call (`soft`) whose answer is `summary`. */
async function withSession(summary: (mock: LLMock) => void, run: (session: Session, mock: LLMock) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => {
    summary(mock);
    mock.on({ userMessage: /run the command/u, hasToolResult: false }, { toolCalls: [{ id: "call_background", name: "bash", arguments: JSON.stringify({ command: "sleep 1; echo background-output" }) }] });
    mock.on({ predicate: () => true }, { content: "answered" });
  });
  await writeFile(path.join(aimock.env.HOME ?? "", ".omp", "agent", "config.yml"), "compaction:\n  enabled: false\n  methodOrder: [soft]\n");
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-omp-compaction-"));
  let session: Session | undefined = undefined;
  try {
    session = await runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
    await run(session, aimock.mock);
  } finally {
    await session?.dispose();
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** omp asks for a summary in a request of its own, which offers no tools. */
const asksForSummary = { predicate: (request: { readonly tools?: readonly unknown[] | undefined }): boolean => (request.tools ?? []).length === 0 };
const summarized = (mock: LLMock): void => { mock.on(asksForSummary, { content: "THE_SUMMARY" }); };

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp manual compaction", () => {
  test("the next prompt runs on the summary; compacting again has nothing to do", async () => {
    await withSession(summarized, async (session, mock) => {
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      const before = session.contextUsage().value?.tokens ?? 0;
      expect(await compact(session)).toMatchObject({ kind: "completed" });
      expect(events(session)).toContainEqual(expect.objectContaining({ kind: "compaction_ended", trigger: "manual", outcome: "completed" }));
      expect(session.contextUsage().value?.tokens ?? before).toBeLessThan(before);
      expect(await compact(session)).toMatchObject({ kind: "failed", code: "not_compacted", reason: "Already compacted" });
      expect(await runTurn(session, "after")).toEqual({ kind: "completed" });
      const last = JSON.stringify(mock.getRequests().at(-1)?.body?.messages);
      expect(last).toContain("THE_SUMMARY");
      expect(last).not.toContain("fill the context");
    });
  }, 60_000);

  test("a summary the provider refuses fails the compaction, not the session", async () => {
    await withSession((mock) => {
      mock.on(asksForSummary, { status: 401, error: { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided." } });
    }, async (session) => {
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      expect(await compact(session)).toMatchObject({ kind: "failed", code: "native_failed" });
      expect(await runTurn(session, "after")).toEqual({ kind: "completed" });
    });
  }, 60_000);

  test("a background command that ends during the compaction still reaches the model", async () => {
    await withSession((mock) => { mock.on(asksForSummary, { content: "THE_SUMMARY" }, { latency: 1500 }); }, async (session, mock) => {
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
      await session.prompt("run the command");
      await vi.waitFor(() => { expect(events(session).some((event) => event.kind === "tool_call_started")).toBe(true); }, 20_000);
      expect(await session.steer?.("one more thing")).toMatchObject({ kind: "accepted" });
      const ended = (count: number) => (): void => { expect(events(session).filter((event) => event.kind === "turn_ended")).toHaveLength(count); };
      await vi.waitFor(ended(3), 20_000);
      expect(await compact(session)).toMatchObject({ kind: "completed" });
      await vi.waitFor(ended(4), 20_000);
      const last = JSON.stringify(mock.getRequests().at(-1)?.body?.messages);
      expect(last).toContain("THE_SUMMARY");
      expect(last).toContain("background-output");
    });
  }, 60_000);
});
