import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMock } from "@copilotkit/aimock";
import { describe, expect, test } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import type { Session, SessionOptions } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";
import { newPrompts, oldPrompts, promptSemantics, resumedMarker } from "./support/resumed-prompts.js";

const FILL = `fill the context ${"alpha beta gamma ".repeat(3000)}`;
const USER_PROMPT = "OAR_USER_SYSTEM_MD_1186";
const PROJECT = "OAR_PROJECT_AGENTS_MD_5521";

/** The system text of the last request that ran a turn (a summary request offers no tools). */
function lastSystem(mock: LLMock): string {
  const request = mock.getRequests().findLast((entry) => (entry.body?.tools ?? []).length > 0);
  return (request?.body?.messages ?? []).flatMap(({ role, content }) => role === "system"
    ? [typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n")]
    : []).join("\n");
}

const markers = (text: string): string[] => [oldPrompts.systemPrompt, newPrompts.systemPrompt, USER_PROMPT, PROJECT].filter((marker) => text.includes(marker));

/** Real omp whose user has a `SYSTEM.md`, in a project with an `AGENTS.md`. */
async function withOmp(run: (open: (options?: Partial<SessionOptions>) => Promise<Session>, mock: LLMock, home: string) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => { mock.on({ predicate: () => true }, { content: "answered" }); });
  const cwd = await mkdtemp(path.join(tmpdir(), "oar-omp-system-prompt-"));
  const agent = path.join(aimock.env.HOME ?? "", ".omp", "agent");
  await writeFile(path.join(agent, "config.yml"), "compaction:\n  enabled: false\n  methodOrder: [soft]\n");
  await writeFile(path.join(agent, "SYSTEM.md"), USER_PROMPT);
  await writeFile(path.join(cwd, "AGENTS.md"), PROJECT);
  const sessions: Session[] = [];
  try {
    await run(async (options = {}) => {
      const session = await runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null }, ...options });
      sessions.push(session);
      return session;
    }, aimock.mock, aimock.env.HOME ?? "");
  } finally {
    for (const session of sessions) { await session.dispose(); }
    await aimock.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp system prompt", () => {
  test.each([true, false])("a resume (prompt supplied again: %s) runs what the runtime declares, before and after a compaction", async (supplied) => {
    await withOmp(async (open, mock) => {
      const first = await open({ systemPrompt: oldPrompts.systemPrompt });
      expect(await runTurn(first, "first")).toEqual({ kind: "completed" });
      expect(markers(lastSystem(mock))).toEqual([oldPrompts.systemPrompt, PROJECT]);
      await first.dispose();

      const session = await open({ resume: first.id, ...(supplied ? { systemPrompt: newPrompts.systemPrompt } : {}) });
      const semantics = promptSemantics(createOmpRuntime(), "systemPrompt");
      for (const compacted of [false, true]) {
        if (compacted) {
          expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
          expect(await runTurn(session, FILL)).toEqual({ kind: "completed" });
          expect(await session.compact?.({ timeoutMs: 20_000 })).toMatchObject({ kind: "completed" });
        }
        expect(await runTurn(session, "next")).toEqual({ kind: "completed" });
        const declared = resumedMarker(semantics, { saved: oldPrompts.systemPrompt, provided: supplied ? newPrompts.systemPrompt : undefined }, compacted);
        // With no replacement, the default is the user's own SYSTEM.md.
        expect(markers(lastSystem(mock))).toEqual([...(declared.length === 0 ? [USER_PROMPT] : declared), PROJECT]);
      }
    });
  }, 60_000);

  test("the text reaches the provider as written; a blank one runs neither omp's prompt nor the user's", async () => {
    await withOmp(async (open, mock, home) => {
      const literal = "Be the host's agent. @AGENTS.md {{x}} $HOME <b>&amp;</b>\r\n\n\n  {% if z %}\tindented{% endif %}";
      expect(await runTurn(await open({ systemPrompt: literal }), "first")).toEqual({ kind: "completed" });
      expect(lastSystem(mock)).toContain(literal);
      expect(await runTurn(await open({ systemPrompt: "  \n" }), "second")).toEqual({ kind: "completed" });
      const blank = lastSystem(mock);
      expect(markers(blank)).toEqual([PROJECT]);
      // With no SYSTEM.md either, omp runs its own prompt; a blank replacement must not.
      await rm(path.join(home, ".omp", "agent", "SYSTEM.md"));
      expect(await runTurn(await open(), "third")).toEqual({ kind: "completed" });
      expect(blank.length).toBeLessThan(lastSystem(mock).length / 2);
    });
  }, 60_000);
});
