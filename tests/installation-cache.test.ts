import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, test } from "vitest";
import type { InstallationProbe } from "../packages/oar/src/contracts/installation.js";
import { clearInstallationCache, executableInstallation } from "../packages/oar/src/shared/installation.js";

const dirs: string[] = [];
afterEach(async () => {
  clearInstallationCache();
  await Promise.all(dirs.splice(0).map(async (dir) => rm(dir, { recursive: true, force: true })));
});

/** A POSIX executable that answers --version and any readiness check, logging each start to `runs` beside it. */
async function fakeCli(dir: string, name: string, version: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, `#!/bin/sh\necho x >> ${JSON.stringify(path.join(dir, "runs"))}\n[ "$1" = "--version" ] && echo "${version}"\nexit 0\n`);
  await chmod(file, 0o755);
  return file;
}

/** Waits until `dir` has logged a start: a probe has registered its run and is in flight. */
async function started(dir: string): Promise<void> {
  if (await runs(dir) > 0) {
    return;
  }
  await sleep(10);
  await started(dir);
}

/** Like fakeCli at version 1.0.0, but every start takes `seconds` to answer. */
async function slowCli(dir: string, seconds: number): Promise<string> {
  const file = path.join(dir, "slow-cli");
  await writeFile(file, `#!/bin/sh\necho x >> ${JSON.stringify(path.join(dir, "runs"))}\nsleep ${String(seconds)}\n[ "$1" = "--version" ] && echo 1.0.0\nexit 0\n`);
  await chmod(file, 0o755);
  return file;
}

async function runs(dir: string): Promise<number> {
  const text = await readFile(path.join(dir, "runs"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

async function versionOf(probe: InstallationProbe): Promise<string | null> {
  const snapshot = await probe();
  return snapshot.kind === "available" && snapshot.via === "executable" ? snapshot.version ?? null : null;
}

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-installation-cache-"));
  dirs.push(dir);
  return dir;
}

test.skipIf(process.platform === "win32")("an unchanged executable is not started again", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  assert.equal(await versionOf(probe), "1.0.0");
  assert.equal(await versionOf(probe), "1.0.0");
  // Readiness plus --version once; the second probe started nothing.
  assert.equal(await runs(dir), 2);
  clearInstallationCache();
  await probe();
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a replaced executable is probed again and reports its new version", async () => {
  const dir = await scratch();
  const cli = await fakeCli(dir, "fake-cli", "1.0.0");
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", cli);
  assert.equal(await versionOf(probe), "1.0.0");
  const previous = await stat(cli);
  await rm(cli);
  await fakeCli(dir, "fake-cli", "2.0.0");
  await utimes(cli, previous.atime, new Date(previous.mtimeMs + 2000));
  assert.equal(await versionOf(probe), "2.0.0");
});

test.skipIf(process.platform === "win32")("version-manager shims are never cached", async () => {
  const shims = path.join(await scratch(), "shims");
  await mkdir(shims);
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(shims, "fake-cli", "1.0.0"));
  await probe();
  await probe();
  assert.equal(await runs(shims), 2);
});

test.skipIf(process.platform === "win32")("a missing executable is never cached", async () => {
  const dir = await scratch();
  const later = executableInstallation("OAR_FIXTURE_CACHE_BIN", path.join(dir, "later-cli"));
  const before = await later();
  assert.equal(before.kind, "not_found");
  await fakeCli(dir, "later-cli", "3.0.0");
  assert.equal(await versionOf(later), "3.0.0");
});

test.skipIf(process.platform === "win32")("a different environment probes again", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  await probe({ env: { OAR_FIXTURE_HOME: "/a" } });
  await probe({ env: { OAR_FIXTURE_HOME: "/b" } });
  await probe({ env: { OAR_FIXTURE_HOME: "/a" } });
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("concurrent probes of one unchanged executable share a single run", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  const versions = await Promise.all([probe(), probe({ timeoutMs: 10_000 }), probe()].map(async (pending) => {
    const snapshot = await pending;
    return snapshot.kind === "available" && snapshot.via === "executable" ? snapshot.version ?? null : null;
  }));
  assert.deepEqual(versions, ["1.0.0", "1.0.0", "1.0.0"]);
  assert.equal(await runs(dir), 2);
});

test.skipIf(process.platform === "win32")("a joiner gives up at its own deadline without stopping the run it joined", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await slowCli(dir, 0.5), [], ["--help"]);
  let ownerDone = false;
  const owner = (async () => {
    const snapshot = await probe();
    ownerDone = true;
    return snapshot;
  })();
  await assert.rejects(probe({ timeoutMs: 200 }), /timeout after 200 ms/u);
  assert.equal(ownerDone, false);
  assert.equal(await versionOf(async () => owner), "1.0.0");
  assert.equal(await runs(dir), 2);
});

test.skipIf(process.platform === "win32")("a caller after clearInstallationCache does not join a run started before it", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await slowCli(dir, 0.2), [], ["--help"]);
  const before = probe();
  await started(dir);
  clearInstallationCache();
  const after = probe();
  assert.deepEqual([await versionOf(async () => before), await versionOf(async () => after)], ["1.0.0", "1.0.0"]);
  await probe();
  // Each started its own run, and only the one started after the clear was kept.
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a run in flight across clearInstallationCache is not cached", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await slowCli(dir, 0.2), [], ["--help"]);
  const straddling = probe();
  await started(dir);
  clearInstallationCache();
  assert.equal(await versionOf(async () => straddling), "1.0.0");
  await probe();
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("joiners of a run that timed out start one more run between them", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await slowCli(dir, 0.3), [], ["--help"]);
  const owner = probe({ timeoutMs: 150 });
  const joiners = [probe({ timeoutMs: 5000 }), probe({ timeoutMs: 5000 }), probe({ timeoutMs: 5000 })];
  await assert.rejects(owner, /timeout after/u);
  assert.deepEqual(await Promise.all(joiners.map(async (joiner) => versionOf(async () => joiner))), ["1.0.0", "1.0.0", "1.0.0"]);
  // At most the owner's readiness, then one readiness and --version for all three joiners.
  assert.ok(await runs(dir) <= 3);
});

test.skipIf(process.platform === "win32")("a caller without a budget does not wait on a run under a longer budget", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await slowCli(dir, 0.2), [], ["--help"]);
  const budgeted = probe({ timeoutMs: 60_000 });
  const unbounded = probe();
  assert.deepEqual([await versionOf(async () => budgeted), await versionOf(async () => unbounded)], ["1.0.0", "1.0.0"]);
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a joiner reports the shadowed copies of its own lookup", async () => {
  const [first, second] = [await scratch(), await scratch()];
  const cli = await slowCli(first, 0.2);
  await slowCli(second, 0.2);
  const env = { PATH: [first, second].join(path.delimiter) };
  const pinned = executableInstallation("OAR_FIXTURE_CACHE_BIN", cli)({ env });
  const onPath = await executableInstallation("OAR_FIXTURE_CACHE_BIN", "slow-cli")({ env });
  assert.deepEqual(await pinned, { kind: "available", via: "executable", command: cli, version: "1.0.0" });
  assert.deepEqual(onPath, { kind: "available", via: "executable", command: cli, version: "1.0.0", shadowed: [path.join(second, "slow-cli")] });
  assert.equal(await runs(first), 1);
});
