import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Session, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { asRecord, parseJson, type JsonRecord } from "../../../packages/oar/src/shared/json.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) { cleanup(); } });

function fakeOmp(): { readonly open: (options: Partial<SessionOptions>) => Promise<Session>; readonly logged: () => JsonRecord[]; readonly configs: () => string[] } {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-denied-test-"));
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
    open: async (options) => createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_LOG: log }, ...options }),
    logged,
    configs: () => logged().flatMap(({ argv }) => (Array.isArray(argv) ? argv.map(String).filter((_, at) => argv[at - 1] === "--config") : [])),
  };
}

test.skipIf(process.platform === "win32")("denied tools are a private settings file that goes with the session", async () => {
  const omp = fakeOmp();
  const session = await omp.open({ disallowedTools: ["bash", "mcp__echo_say", "computer.paste"] });
  const [config = ""] = omp.configs();
  try {
    const denied = { tools: { approval: { bash: "deny", mcp__echo_say: "deny", "computer.paste": "deny" } } };
    expect(omp.logged()).toContainEqual({ settings: [JSON.stringify(denied)] });
    expect((statSync(config).mode & 0o777).toString(8)).toBe("600");
  } finally { await session.dispose(); }
  expect(existsSync(path.dirname(config))).toBe(false);
});

test.skipIf(process.platform === "win32")("an empty list changes nothing", async () => {
  const omp = fakeOmp();
  const session = await omp.open({ disallowedTools: [] });
  await session.dispose();
  expect(omp.configs()).toEqual([]);
});

test.skipIf(process.platform === "win32")("denied tools go beside the session's MCP settings, and both go when the open fails", async () => {
  const omp = fakeOmp();
  const mcpServers = [{ name: "echo", command: "node" }];
  const session = await omp.open({ disallowedTools: ["bash"], mcpServers });
  await session.dispose();
  expect(omp.logged()).toContainEqual({ settings: [JSON.stringify({ tools: { approval: { bash: "deny" } } }), "mcp:\n  shared: false\n"] });
  await expect(omp.open({ disallowedTools: ["bash"], mcpServers: [{ name: "taken", command: "node" }] })).rejects.toMatchObject({ option: "mcpServers" });
  expect(omp.configs()).toHaveLength(4);
  expect(omp.configs().filter((config) => existsSync(path.dirname(config)))).toEqual([]);
});
