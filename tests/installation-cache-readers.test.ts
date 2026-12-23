import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createFxRuntime, createMiniMaxCodeRuntime, createOiRuntime } from "../packages/oar/src/community/index.js";
import type { InstallationProbe } from "../packages/oar/src/contracts/installation.js";
import { antigravityRuntime, devinRuntime, museRuntime } from "../packages/oar/src/index.js";
import { clearInstallationCache, executableInstallation } from "../packages/oar/src/shared/installation.js";

const dirs: string[] = [];
afterEach(async () => {
  clearInstallationCache();
  await Promise.all(dirs.splice(0).map(async (dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-installation-readers-"));
  dirs.push(dir);
  return dir;
}

interface Cli {
  readonly version: string;
  readonly help: string;
}

/** Moves a CLI into place, as the vendors' installers do. Each start adds a line to `runs` beside it. */
async function place(file: string, cli: Cli): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const text = `#!/bin/sh\necho x >> '${file}.runs'\n[ "$1" = "--version" ] && echo '${cli.version}' && exit 0\ncat <<'HELP'\n${cli.help}\nHELP\n`;
  await writeFile(`${file}.new`, text);
  await chmod(`${file}.new`, 0o755);
  await rename(`${file}.new`, file);
}

async function started(file: string): Promise<number> {
  const text = await readFile(`${file}.runs`, "utf8");
  return text.split("\n").filter(Boolean).length;
}

async function versionOf(probe: InstallationProbe, env: Record<string, string> = {}): Promise<string> {
  const snapshot = await probe({ env });
  assert.ok(snapshot.kind === "available" && snapshot.via === "executable", JSON.stringify(snapshot));
  return snapshot.version ?? "";
}

interface Fixture {
  readonly runtime: { readonly id: string; readonly installation: InstallationProbe };
  readonly bin: string;
  readonly help: string;
  readonly print: (version: string) => string;
}

/** An upgrade replaces the file these commands resolve to. */
const REPLACED: readonly Fixture[] = [
  { runtime: antigravityRuntime, bin: "OAR_ANTIGRAVITY_BIN", help: "Usage of agy:\n  --conversation", print: (version) => version },
  { runtime: devinRuntime, bin: "OAR_DEVIN_BIN", help: "", print: (version) => `devin ${version}` },
  { runtime: createFxRuntime(), bin: "OAR_FX_BIN", help: "Start an ACP server over stdio\n  --permission-mode <mode>", print: (version) => version },
  { runtime: createOiRuntime(), bin: "OAR_OI_BIN", help: "oi rpc  JSON-RPC 2.0 (ACP) agent over stdio\n  --no-save", print: (version) => `oi ${version}` },
];

/** These commands are launchers: an upgrade changes only the release they start. */
const LAUNCHED: readonly Fixture[] = [
  { runtime: museRuntime, bin: "OAR_MUSE_BIN", help: "", print: (version) => `Muse Code ${version}` },
  { runtime: createMiniMaxCodeRuntime(), bin: "OAR_MINIMAX_CODE_BIN", help: "Run MiniMax Code as an Agent Client Protocol server over stdio", print: (version) => version },
];

describe.skipIf(process.platform === "win32")("probes with their own version reader", () => {
  test.each(REPLACED)("$runtime.id starts an unchanged executable once and a replaced one again", async ({ runtime, bin, help, print }) => {
    const file = path.join(await scratch(), "cli");
    const read = async (): Promise<string> => versionOf(runtime.installation, { [bin]: file });
    await place(file, { version: print("2.0.0"), help });
    expect(await Promise.all([read(), read(), read()])).toEqual(["2.0.0", "2.0.0", "2.0.0"]);
    expect(await read()).toBe("2.0.0");
    // The help check and --version, once each.
    expect(await started(file)).toBe(2);
    await place(file, { version: print("2.0.1"), help });
    expect(await read()).toBe("2.0.1");
    expect(await started(file)).toBe(4);
  });

  test("devin's link is followed to the release it points at", async () => {
    const dir = await scratch();
    const link = path.join(dir, "devin");
    await symlink(path.join(dir, "current", "devin"), link);
    const install = async (version: string): Promise<string> => {
      await place(path.join(dir, version, "devin"), { version: `devin ${version}`, help: "" });
      await rm(path.join(dir, "current"), { force: true });
      await symlink(version, path.join(dir, "current"));
      return versionOf(devinRuntime.installation, { OAR_DEVIN_BIN: link });
    };
    expect(await install("2.0.0")).toBe("2.0.0");
    expect(await install("2.0.1")).toBe("2.0.1");
  });

  test.each(LAUNCHED)("$runtime.id reports the release behind an unchanged launcher", async ({ runtime, bin, help, print }) => {
    const dir = await scratch();
    const [release, launcher] = [path.join(dir, "release"), path.join(dir, "launcher")];
    await writeFile(launcher, `#!/bin/sh\nexec '${release}' "$@"\n`);
    await chmod(launcher, 0o755);
    await place(release, { version: print("2.0.0"), help });
    expect(await versionOf(runtime.installation, { [bin]: launcher })).toBe("2.0.0");
    await place(release, { version: print("2.0.1"), help });
    expect(await versionOf(runtime.installation, { [bin]: launcher })).toBe("2.0.1");
  });
});

test.skipIf(process.platform === "win32")("two readers of one executable do not share a version", async () => {
  const file = path.join(await scratch(), "cli");
  await place(file, { version: "one two", help: "" });
  const reading = (word: number): InstallationProbe =>
    executableInstallation("OAR_FIXTURE_CACHE_BIN", file, [], undefined, { readVersion: (stdout) => stdout.trim().split(" ")[word], readVersionKey: `word-${word}` });
  expect([await versionOf(reading(0)), await versionOf(reading(1))]).toEqual(["one", "two"]);
});
