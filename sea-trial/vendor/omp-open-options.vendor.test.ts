import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMock } from "@copilotkit/aimock";
import { describe, expect, test } from "vitest";
import { createOmpRuntime } from "../../packages/oar/src/community/omp/index.js";
import { asRecord, parseJson } from "../../packages/oar/src/shared/json.js";
import type { Session, SessionOptions } from "../../packages/oar/src/index.js";
import { OMP_AIMOCK_MODEL, startOmpAimock } from "../harness/omp-aimock.js";
import { expectAvailable, runTurn } from "./support/asserts.js";

interface Omp {
  readonly root: string;
  /** Open a session, run one turn, close it, and return it. */
  readonly turn: (options?: Partial<SessionOptions>) => Promise<Session>;
  readonly mock: LLMock;
}

async function withOmp(config: (root: string) => string, run: (omp: Omp) => Promise<void>): Promise<void> {
  const runtime = createOmpRuntime();
  const installation = await runtime.installation();
  expectAvailable(installation, "omp");
  const aimock = await startOmpAimock((mock) => { mock.on({ predicate: () => true }, { content: "answered" }); });
  const made = await mkdtemp(path.join(tmpdir(), "oar-omp-options-"));
  const root = await realpath(made);
  const cwd = path.join(root, "project");
  await mkdir(cwd);
  await writeFile(path.join(aimock.env.HOME ?? "", ".omp", "agent", "config.yml"), config(root));
  try {
    await run({ root, mock: aimock.mock, turn: async (options = {}) => {
      const session = await runtime.session(installation, { cwd, model: OMP_AIMOCK_MODEL, env: { ...aimock.env, PI_CODING_AGENT_DIR: null, PI_CONFIG_DIR: null }, ...options });
      try { expect(await runTurn(session, "hello")).toEqual({ kind: "completed" }); } finally { await session.dispose(); }
      return session;
    } });
  } finally {
    await aimock.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The name in the session file, which omp's own session list shows, and who omp says gave it. */
async function savedName(session: Session): Promise<unknown> {
  const file = await session.nativeSessionFile?.() ?? "";
  const text = await readFile(file, "utf8");
  const header = asRecord(parseJson(text.split("\n")[0] ?? ""));
  return [header?.title, header?.source];
}

describe.skipIf(process.env.OAR_TEST !== "omp-aimock")("omp session name and directories", () => {
  test("a name is saved with a session that has none, and never replaces one", async () => {
    await withOmp(() => "", async ({ turn }) => {
      const named = await turn({ name: "Nightly\treview" });
      expect(await savedName(named)).toEqual(["Nightly review", "user"]);
      expect(await savedName(await turn({ resume: named.id, name: "Another" }))).toEqual(["Nightly review", "user"]);
      const unnamed = await turn();
      expect(await savedName(unnamed)).toEqual(["", undefined]);
      expect(await savedName(await turn({ resume: unnamed.id, name: "Later" }))).toEqual(["Later", "user"]);
    });
  }, 60_000);

  test("directories reach the model beside the configured ones; a resume keeps them and adds its own", async () => {
    await withOmp((root) => `workspace:\n  additionalDirectories: [${JSON.stringify(path.join(root, "configured"))}]\n`, async ({ root, turn, mock }) => {
      const names = ["configured", "first extra", "second extra"];
      for (const name of names) { await mkdir(path.join(root, name)); }
      const seen = (): string[] => {
        const system = JSON.stringify(mock.getRequests().at(-1)?.body?.messages.filter((message) => message.role === "system"));
        return names.filter((name) => system.includes(JSON.stringify(path.join(root, name)).slice(1, -1)));
      };
      const { id } = await turn({ additionalDirectories: ["../first extra"] });
      expect(seen()).toEqual(["configured", "first extra"]);
      await turn({ resume: id });
      expect(seen()).toEqual(["configured", "first extra"]);
      // omp saves the flag before OAR can refuse a resume, so a refused one must not have passed it.
      const second = { resume: id, additionalDirectories: [path.join(root, "second extra")] };
      await expect(turn({ ...second, cwd: root })).rejects.toMatchObject({ option: "cwd" });
      await turn({ resume: id });
      expect(seen()).toEqual(["configured", "first extra"]);
      await turn(second);
      expect(seen()).toEqual(names);
    });
  }, 60_000);
});
