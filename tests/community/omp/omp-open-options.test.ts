import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Session, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { ompArgs, validateOmpOptions } from "../../../packages/oar/src/community/omp/open.js";
import { asRecord, parseJson, type JsonRecord } from "../../../packages/oar/src/shared/json.js";

const SESSION = "01a29166-2dc2-7061-a810-ddd984ee9e91";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { cleanup(); } });

function fakeOmp(scenario = "ok"): { readonly open: (options: Partial<SessionOptions>) => Promise<Session>; readonly names: () => JsonRecord[]; readonly launches: () => string[][]; readonly saved: () => unknown } {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-options-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "omp.log");
  writeFileSync(log, "");
  const logged = (): JsonRecord[] => readFileSync(log, "utf8").split("\n").flatMap((line) => asRecord(parseJson(line)) ?? []);
  return {
    open: async (options) => createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_LOG: log, FAKE_OMP_SCENARIO: scenario }, ...options }),
    names: () => logged().filter((sent) => sent.type === "set_session_name"),
    /** The --add-dir values of each start of omp. */
    launches: () => logged().flatMap(({ argv }) => Array.isArray(argv) ? [argv.filter((_, index) => argv[index - 1] === "--add-dir").map(String)] : []),
    saved: () => asRecord(parseJson(readFileSync(path.join(home, ".omp", "agent", "sessions", "fake", `${SESSION}.jsonl`), "utf8").split("\n")[1] ?? ""))?.additionalDirectories,
  };
}

/** How many starts of omp a session's record holds. */
const starts = (session: Session): number => session.records().filter((record) => record.kind === "frame" && record.body.type === "ready").length;

test.skipIf(process.platform === "win32")("a session without a name gets the host's; one with a name keeps it", async () => {
  const fresh = fakeOmp();
  await (await fresh.open({ name: "Nightly review" })).dispose();
  expect(fresh.names()).toMatchObject([{ name: "Nightly review" }]);
  const resumed = fakeOmp();
  await (await resumed.open({ name: "Nightly review", resume: SESSION })).dispose();
  expect(resumed.names()).toHaveLength(1);
  const named = fakeOmp("named");
  await (await named.open({ name: "Nightly review", resume: SESSION })).dispose();
  expect(named.names()).toEqual([]);
});

test.skipIf(process.platform === "win32")("a name omp refuses fails the open, and an open refused for another reason names nothing", async () => {
  const omp = fakeOmp();
  await expect(omp.open({ name: "\u0007" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "name", message: /Session name cannot be empty/u });
  const other = fakeOmp();
  await expect(other.open({ name: "Nightly review", effort: "medium" })).rejects.toMatchObject({ option: "effort" });
  expect(other.names()).toEqual([]);
});

test("a blank name and an empty directory are refused before omp starts", () => {
  expect(() => { validateOmpOptions({ cwd: "/w", name: " " }); }).toThrow(expect.objectContaining({ option: "name" }));
  expect(() => { validateOmpOptions({ cwd: "/w", additionalDirectories: ["/a", ""] }); }).toThrow(expect.objectContaining({ option: "additionalDirectories" }));
});

test("each further directory is one --add-dir with an absolute path, once", () => {
  const cwd = path.resolve("/w/project");
  expect(ompArgs({ cwd, additionalDirectories: ["../shared lib", "~", path.resolve("/w/shared lib")] }).slice(-4))
    .toEqual(["--add-dir", path.resolve("/w/shared lib"), "--add-dir", path.join(cwd, "~")]);
  expect(ompArgs({ cwd, additionalDirectories: [] })).not.toContain("--add-dir");
});

test.skipIf(process.platform === "win32")("a resume adds only directories the session lacks, and a refused one adds none", async () => {
  const omp = fakeOmp();
  const lib = path.resolve("/w/lib");
  const docs = path.resolve("/w/docs");
  await (await omp.open({ additionalDirectories: [lib] })).dispose();
  // The session has it, and its own cwd needs no adding: one start each.
  const same = await omp.open({ resume: SESSION, additionalDirectories: [lib, "."] });
  await same.dispose();
  expect(starts(same)).toBe(1);
  expect(omp.launches()).toEqual([[lib], []]);
  await expect(omp.open({ resume: SESSION, additionalDirectories: [docs], effort: "medium" })).rejects.toMatchObject({ option: "effort" });
  expect(omp.saved()).toEqual([lib]);
  const resumed = await omp.open({ resume: SESSION, additionalDirectories: [docs] });
  try {
    expect(omp.launches().slice(-2)).toEqual([[], [docs]]);
    expect(omp.saved()).toEqual([lib, docs]);
    // Only the omp the session runs on is on its record.
    expect(starts(resumed)).toBe(1);
  } finally { await resumed.dispose(); }
});
