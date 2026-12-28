import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMock } from "@copilotkit/aimock";
import { describe, expect, test, vi } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import { eventsOf, type Session } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable } from "./support/asserts.js";

const events = (session: Session): ReturnType<typeof eventsOf> => session.records().flatMap((record) => eventsOf(record));
const outcomes = (session: Session): unknown[] => events(session).flatMap((event) => event.kind === "turn_ended" ? [event.outcome] : []);

/** Real omp whose first turn ended on a steer that sent its running command to the background. */
async function withBackgroundCommand(command: string, woken: (mock: LLMock) => void, run: (session: Session) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => {
    mock.on({ userMessage: /run the command/u, hasToolResult: false }, { toolCalls: [{ id: "call_background", name: "bash", arguments: JSON.stringify({ command }) }] });
    mock.on({ userMessage: /meanwhile/u }, { content: "answered meanwhile" });
    woken(mock);
    mock.on({ predicate: () => true }, { content: "ok" });
  });
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-omp-background-"));
  let session: Session | undefined = undefined;
  try {
    session = await runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null } });
    const live = session;
    await live.prompt("run the command");
    await vi.waitFor(() => { expect(events(live).some((event) => event.kind === "tool_call_started")).toBe(true); }, 20_000);
    expect(await live.steer?.("one more thing")).toMatchObject({ kind: "accepted" });
    await vi.waitFor(() => { expect(outcomes(live)).toEqual([{ kind: "completed" }]); }, 20_000);
    await run(live);
  } finally {
    await session?.dispose();
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp background commands", () => {
  test("a prompt runs while the command is still going", async () => {
    await withBackgroundCommand("sleep 30", () => {}, async (session) => {
      expect(await session.prompt("meanwhile")).toMatchObject({ kind: "accepted" });
      await vi.waitFor(() => { expect(outcomes(session)).toEqual([{ kind: "completed" }, { kind: "completed" }]); }, 10_000);
    });
  }, 60_000);

  test("the run its result starts reports its own failure", async () => {
    await withBackgroundCommand("sleep 3; echo background-output", (mock) => {
      mock.on({ predicate: (request) => JSON.stringify(request.messages.at(-1) ?? {}).includes("[took ") }, {
        status: 401, error: { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided." },
      });
    }, async (session) => {
      await vi.waitFor(() => { expect(outcomes(session)).toHaveLength(2); }, 20_000);
      expect(outcomes(session).at(-1)).toMatchObject({ kind: "failed", failure: "auth", status: 401 });
      expect(await session.prompt("meanwhile")).toMatchObject({ kind: "accepted" });
    });
  }, 60_000);

  test("aborting the run its result starts ends it aborted", async () => {
    await withBackgroundCommand("sleep 3; echo background-output", (mock) => {
      mock.on({ predicate: (request) => JSON.stringify(request.messages.at(-1) ?? {}).includes("[took ") }, { content: "late" }, { latency: 20_000 });
    }, async (session) => {
      await vi.waitFor(() => { expect(events(session).filter((event) => event.kind === "turn_active")).toHaveLength(2); }, 20_000);
      expect(await session.abort()).toMatchObject({ kind: "accepted" });
      await vi.waitFor(() => { expect(outcomes(session)).toEqual([{ kind: "completed" }, { kind: "aborted" }]); }, 10_000);
    });
  }, 60_000);
});
