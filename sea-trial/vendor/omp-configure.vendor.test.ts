import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMock } from "@copilotkit/aimock";
import { describe, expect, test } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import type { Session, SessionConfiguration, SessionOptions } from "../../packages/oar/src/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { OMP_AIMOCK_MODEL, startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";

/** A second and third model of the scripted provider: one with a level more, one without any. */
const MORE_MODELS = `      - id: deep
        name: deep
        reasoning: true
        input: [text]
        contextWindow: 32768
        maxTokens: 4096
        thinking:
          mode: effort
          efforts: [low, high, max]
        compat:
          thinkingFormat: openai
      - id: plain
        name: plain
        reasoning: false
        input: [text]
        contextWindow: 32768
        maxTokens: 4096
`;

interface Omp {
  readonly open: (options?: Partial<SessionOptions>) => Promise<Session>;
  readonly mock: LLMock;
  readonly settings: () => Promise<string>;
}

async function withOmp(settings: string, run: (omp: Omp) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => { mock.on({ predicate: () => true }, { content: "answered" }); });
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-omp-configure-"));
  const agent = path.join(aimock.env.HOME ?? "", ".omp", "agent");
  await writeFile(path.join(agent, "models.yml"), MORE_MODELS, { flag: "a" });
  await writeFile(path.join(agent, "config.yml"), settings);
  const sessions: Session[] = [];
  try {
    await run({
      mock: aimock.mock,
      settings: async () => readFile(path.join(agent, "config.yml"), "utf8"),
      open: async (options = {}) => {
        const session = await runtime.session(installation, { cwd, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null }, ...options });
        sessions.push(session);
        return session;
      },
    });
  } finally {
    for (const session of sessions) { await session.dispose(); }
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function configure(session: Session, configuration: SessionConfiguration): Promise<unknown> {
  const result = await session.configure?.(configuration);
  return result?.response.body;
}

/** The model and reasoning level the provider was last asked for, after a turn. */
async function asked(session: Session, mock: LLMock): Promise<unknown[]> {
  expect(await runTurn(session, "hello")).toEqual({ kind: "completed" });
  const body = asRecord(mock.getRequests().at(-1)?.body);
  return [body?.model, body?.reasoning_effort];
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp live configuration", () => {
  test("the next turn runs the new model and level, a resume too, and the user's settings stay", async () => {
    await withOmp("{}\n", async ({ open, mock, settings }) => {
      const session = await open({ model: OMP_AIMOCK_MODEL, effort: "low" });
      expect(await asked(session, mock)).toEqual(["aimock-model", "low"]);
      expect(await configure(session, { model: "aimock/deep" })).toEqual({ kind: "accepted" });
      expect(await asked(session, mock)).toEqual(["deep", "low"]);
      expect(await configure(session, { effort: "max" })).toEqual({ kind: "accepted" });
      expect(await asked(session, mock)).toEqual(["deep", "max"]);
      await session.dispose();
      const resumed = await open({ resume: session.id });
      expect([resumed.model().value, resumed.effort().value]).toEqual(["aimock/deep", "max"]);
      expect(await configure(resumed, { model: "aimock/plain" })).toEqual({ kind: "accepted" });
      expect([resumed.model().value, resumed.effort().value]).toEqual(["aimock/plain", null]);
      expect(await asked(resumed, mock)).toEqual(["plain", undefined]);
      expect(await settings()).toBe("{}\n");
    });
  }, 60_000);

  test("a refused change puts back the model and the user's automatic level", async () => {
    await withOmp("defaultThinkingLevel: auto\n", async ({ open }) => {
      const session = await open({ model: OMP_AIMOCK_MODEL });
      const configured = (): unknown => session.records().flatMap((record) => {
        const native = record.kind === "frame" ? asRecord(record.body.native) : null;
        return native?.command === "get_state" ? [asRecord(native.data)?.configuredThinkingLevel] : [];
      }).at(-1);
      expect(configured()).toBe("auto");
      expect(await configure(session, { model: "aimock/deep", effort: "medium" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
      expect(session.model().value).toBe(OMP_AIMOCK_MODEL);
      expect(configured()).toBe("auto");
      expect(await configure(session, { model: "aimock/missing" })).toMatchObject({ kind: "rejected", reason: "Model not found: aimock/missing" });
    });
  }, 60_000);
});
