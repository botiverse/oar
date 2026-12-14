import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { codexListingCleanup, codexListModels } from "../../packages/oar/src/runtimes/codex/list-models.js";
import { existsSync, readFileSync } from "node:fs";
import { alive, fakeAgentBinary, gone, reportedProcess, signalFixture, withTreeProbe, type AgentTree } from "../fixtures/process-tree.js";

const server = fileURLToPath(new URL("../fixtures/answering-app-server.mjs", import.meta.url));
const listModelsModule = new URL("../../packages/oar/src/runtimes/codex/list-models.ts", import.meta.url).href;

afterEach(() => { vi.unstubAllEnvs(); });

test.each([
  { name: "no cwd and no relocated state", options: {}, cleanup: "background" },
  { name: "unrelated env", options: { env: { OPENAI_API_KEY: "test-key", RUST_LOG: null } }, cleanup: "background" },
  { name: "an explicit cwd", options: { cwd: "/work" }, cleanup: "joined" },
  ...["CODEX_HOME", "HOME", "USERPROFILE"].flatMap((name) => [
    { name: `${name} set`, options: { env: { [name]: "/tmp/home" } }, cleanup: "joined" },
    { name: `${name} removed`, options: { env: { [name]: null } }, cleanup: "joined" },
  ]),
] as const)("a Codex listing with $name cleans up $cleanup", ({ options, cleanup }) => {
  expect(codexListingCleanup(options, "linux")).toBe(cleanup);
});

test("Windows environment names match in any case", () => {
  expect(codexListingCleanup({ env: { codex_home: "C:\\temp\\codex" } }, "win32")).toBe("joined");
  expect(codexListingCleanup({ env: { codex_home: "/tmp/codex" } }, "linux")).toBe("background");
});

/** The fixture tree reported to `file` once it has started. */
async function treeIn(file: string): Promise<AgentTree> {
  await vi.waitFor(() => { expect(existsSync(file)).toBe(true); }, { timeout: 10_000, interval: 20 });
  const row: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof row !== "object" || row === null || !("agent" in row) || !("grandchild" in row)) { throw new Error(`no tree in ${file}`); }
  return { agent: reportedProcess(row.agent), grandchild: reportedProcess(row.grandchild) };
}

function installationIn(dir: string) {
  return { kind: "available", via: "executable", command: fakeAgentBinary(dir, [server]) } as const;
}

test("a default-state listing answers while its slow tree is still stopping, and the tree still ends", async () => {
  await withTreeProbe({ ignoreSigterm: true }, async (probe) => {
    for (const [name, value] of Object.entries({ ...probe.env, OAR_KILL_GRACE_MS: "2000" })) { vi.stubEnv(name, value); }
    const listed = await codexListModels(installationIn(probe.dir), { timeoutMs: 10_000 });
    const tree = await probe.tree();
    expect(listed).toMatchObject({ kind: "ok", models: [{ id: "gpt-fixture" }] });
    expect(alive(tree.agent), "the answer should not wait for the stop").toBe(true);
    expect(await gone(tree.agent, 10_000)).toBe(true);
    expect(await gone(tree.grandchild, 10_000)).toBe(true);
  });
}, 30_000);

test("a listing with an explicit cwd answers only after its tree has stopped", async () => {
  await withTreeProbe({ ignoreSigterm: true }, async (probe) => {
    for (const [name, value] of Object.entries({ ...probe.env, OAR_KILL_GRACE_MS: "500" })) { vi.stubEnv(name, value); }
    const listed = await codexListModels(installationIn(probe.dir), { timeoutMs: 10_000, cwd: probe.dir });
    const tree = await probe.tree();
    expect(listed).toMatchObject({ kind: "ok" });
    expect(await gone(tree.agent, 0)).toBe(true);
    expect(await gone(tree.grandchild, 0)).toBe(true);
  });
}, 30_000);

/** A host process that lists models with its default state and exits as soon as the answer arrives. */
function exitRightAfterListing(dir: string, env: Readonly<Record<string, string>>): ReturnType<typeof spawnSync> {
  const source = `
    import { codexListModels } from ${JSON.stringify(listModelsModule)};
    const listed = await codexListModels(${JSON.stringify(installationIn(dir))}, { timeoutMs: 10000 });
    if (listed.kind !== "ok") { throw new Error(JSON.stringify(listed)); }
    process.exit(23);
  `;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    encoding: "utf8", timeout: 20_000, env: { ...process.env, ...env, OAR_KILL_GRACE_MS: "10000" },
  });
}

test("a host that exits right after a background answer still ends the tree and its descendant", async () => {
  await withTreeProbe({ ignoreSigterm: true }, async (probe) => {
    const host = exitRightAfterListing(probe.dir, probe.env);
    const tree = await probe.tree();
    expect(host.error).toBeUndefined();
    // A host leaving mid-stop gets the exit hook's existing line, as it does during a joined listing's stop on main.
    expect(String(host.stderr)).toMatch(/^(?:\[oar\] Descendant cleanup could not be verified: [^\n]*\n)?$/u);
    expect(host.status).toBe(23);
    expect(await gone(tree.agent), "agent survived the host").toBe(true);
    expect(await gone(tree.grandchild), "descendant survived the host").toBe(true);
  });
}, 30_000);

test("repeated background reads leave no tree behind", async () => {
  // oxlint-disable-next-line eslint/max-statements -- Five reads, each tree collected, then all checked and reaped.
  await withTreeProbe({ ignoreSigterm: true }, async (probe) => {
    for (const [name, value] of Object.entries({ ...probe.env, OAR_KILL_GRACE_MS: "300" })) { vi.stubEnv(name, value); }
    const trees: AgentTree[] = [];
    try {
      for (let read = 0; read < 5; read += 1) {
        const file = path.join(probe.dir, `pids-${String(read)}.json`);
        vi.stubEnv("OAR_FIXTURE_PIDS", file);
        // oxlint-disable-next-line no-await-in-loop -- Reads run back to back, as a host refreshing its picker would.
        await expect(codexListModels(installationIn(probe.dir), { timeoutMs: 10_000 })).resolves.toMatchObject({ kind: "ok" });
        // oxlint-disable-next-line no-await-in-loop -- Each read reports its own tree.
        trees.push(await treeIn(file));
      }
      const left = await Promise.all(trees.flatMap(({ agent, grandchild }) => [agent, grandchild]).map(async (identity) => gone(identity, 10_000)));
      expect(left).toEqual(Array.from({ length: 10 }, () => true));
    } finally {
      for (const { agent, grandchild } of trees) { signalFixture(agent); signalFixture(grandchild); }
    }
  });
}, 60_000);
