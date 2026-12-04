/* oxlint-disable eslint/max-statements -- Each test plays one start through a host's command in observable order. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { createBottegaRuntime, type BottegaChildProcess } from "../../packages/oar/src/runtimes/bottega/index.js";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { clearInstallationCache } from "../../packages/oar/src/shared/installation.js";

// A host that carries bottega in its own executable (a single-file Raft
// Computer) says how to run it. Here the "host" is this Node running a script
// that stands in for the host's hidden mode: the scripted serve for a session,
// and a listing that answers only when bottega's arguments follow the host's.
const scratch = mkdtempSync(path.join(tmpdir(), "oar-bottega-carried-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); clearInstallationCache(); });

const fakeServe = fileURLToPath(new URL("fake-bottega-serve.mjs", import.meta.url));
const lister = path.join(scratch, "host-mode.mjs");
writeFileSync(lister, [
  "const [mode, ...rest] = process.argv.slice(2);",
  "if (mode !== '__bottega' || rest.join(' ') !== 'models --json --stale') { console.error('asked ' + process.argv.slice(2).join(' ')); process.exit(2); }",
  "console.log(JSON.stringify({ models: [{ provider: 'openrouter', id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', default: true }] }));",
].join("\n"));
chmodSync(lister, 0o755);

describe.skipIf(process.platform === "win32")("bottega a host carries", () => {
  test("is installed with nothing on PATH, and a session runs through the host's command, asked at each start", async () => {
    let asked = 0;
    const carried = (): BottegaChildProcess => { asked += 1; return { command: process.execPath, args: [fakeServe] }; };
    const runtime = createBottegaRuntime({ carried });
    const installation = await runtime.installation({ env: { PATH: scratch, OAR_BOTTEGA_BIN: "" } });
    expect(installation).toEqual({ kind: "available", via: "bundled" });
    expect(await runtime.install({})).toMatchObject({ kind: "already_installed" });
    if (installation.kind !== "available") { throw new Error("not available"); }
    const session = await runtime.session(installation, { cwd: process.cwd() });
    try {
      expect(session.id).toBe("1112-0900-fake");
      const started = await session.prompt("hello");
      if (started.kind !== "accepted") { throw new Error("not accepted"); }
      expect(await awaitTurnEnd(session, started.seq)).toEqual({ kind: "completed" });
    } finally {
      await session.dispose();
    }
    const again = await runtime.session(installation, { cwd: process.cwd() });
    await again.dispose();
    expect(asked).toBe(2);
  });

  test("lists models with the host's arguments before bottega's own", async () => {
    const runtime = createBottegaRuntime({ carried: () => ({ command: process.execPath, args: [lister, "__bottega"] }) });
    expect(await runtime.listModels({ kind: "available", via: "bundled" }, { env: { PATH: scratch } })).toEqual({
      kind: "ok",
      models: [{ id: "openrouter/deepseek/deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash", provider: { id: "openrouter" }, default: true }],
    });
  });
});
