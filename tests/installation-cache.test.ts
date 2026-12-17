import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { InstallationProbe } from "../packages/oar/src/contracts/installation.js";
import { clearInstallationCache, executableInstallation } from "../packages/oar/src/shared/installation.js";
import { probeWithCache, type ProbeRequest } from "../packages/oar/src/shared/installation-cache.js";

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

function memoryRequest(index: number): ProbeRequest {
  return { candidate: { command: process.execPath, shadowed: [] }, readiness: undefined, options: {}, env: { OAR_FIXTURE_HOME: String(index) }, budget: undefined };
}

// oxlint-disable-next-line eslint/max-statements -- Exercise eviction, recency refresh, and both cache-hit outcomes in one sequence.
test("a long-lived host evicts the least recently used environment instead of growing forever", async () => {
  let calls = 0;
  const run = async (request: ProbeRequest) => {
    calls += 1;
    return { kind: "available", via: "executable", command: request.candidate.command, version: "1.0.0" } as const;
  };
  for (let index = 0; index < 2049; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Fill every cache generation in deterministic order without child processes.
    await probeWithCache(memoryRequest(index), run);
  }
  expect(calls).toBe(2049);
  await probeWithCache(memoryRequest(0), run);
  expect(calls).toBe(2050);
  await probeWithCache(memoryRequest(2048), run);
  await probeWithCache(memoryRequest(0), run);
  expect(calls).toBe(2050);
  await probeWithCache(memoryRequest(1), run);
  expect(calls).toBe(2051);
});

test("a failed replacement probe cannot retain the stale executable version", async () => {
  let calls = 0;
  const run = async (request: ProbeRequest) => {
    calls += 1;
    return calls === 2 ? {
      kind: "unsupported", code: "version_unsupported", via: "executable",
      command: request.candidate.command, reason: "replacement failed", requiredVersion: "2.0.0",
    } as const : { kind: "available", via: "executable", command: request.candidate.command, version: "1.0.0" } as const;
  };
  const command = await fakeCli(await scratch(), "replacement", "1.0.0");
  const request = { ...memoryRequest(0), candidate: { command, shadowed: [] } };
  await probeWithCache(request, run);
  await writeFile(command, "replacement with a new file identity\n");
  await probeWithCache(request, run);
  await probeWithCache(request, run);
  expect(calls).toBe(3);
});

test.skipIf(process.platform === "win32")("concurrent probes under the same step timeouts share one run", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  assert.deepEqual(await Promise.all([versionOf(probe), versionOf(probe), versionOf(probe)]), ["1.0.0", "1.0.0", "1.0.0"]);
  assert.equal(await runs(dir), 2);
});

test.skipIf(process.platform === "win32")("concurrent probes share a failed run and the next probe runs again", async () => {
  const dir = await scratch();
  const hung = path.join(dir, "hung-cli");
  await writeFile(hung, `#!/bin/sh\necho x >> ${JSON.stringify(path.join(dir, "runs"))}\nsleep 10\n`);
  await chmod(hung, 0o755);
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", hung, [], ["--help"], { readinessTimeoutMs: 1000 });
  const outcomes = await Promise.allSettled([probe(), probe(), probe(), probe()]);
  assert.ok(outcomes.every((outcome) => outcome.status === "rejected" && /--help: .*timeout after 1000 ms/u.test(String(outcome.reason))));
  assert.equal(await runs(dir), 1);
  await assert.rejects(probe(), /--help: .*timeout after 1000 ms/u);
  assert.equal(await runs(dir), 2);
});

test.skipIf(process.platform === "win32")("a probe with a budget runs on its own", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  assert.deepEqual(await Promise.all([versionOf(probe), versionOf(async () => probe({ timeoutMs: 10_000 }))]), ["1.0.0", "1.0.0"]);
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a run started before clearInstallationCache serves no later probe", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  const before = versionOf(probe);
  clearInstallationCache();
  const after = versionOf(probe);
  assert.deepEqual([await before, await after], ["1.0.0", "1.0.0"]);
  await probe();
  // The probe after the clear started its own run, and only that run was kept.
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a run in flight across clearInstallationCache is not kept", async () => {
  const dir = await scratch();
  const probe = executableInstallation("OAR_FIXTURE_CACHE_BIN", await fakeCli(dir, "fake-cli", "1.0.0"), [], ["--help"]);
  const straddling = probe();
  clearInstallationCache();
  await straddling;
  await probe();
  assert.equal(await runs(dir), 4);
});

test.skipIf(process.platform === "win32")("a shared run reports each probe's own shadowed copies", async () => {
  const [first, second] = [await scratch(), await scratch()];
  const cli = await fakeCli(first, "fake-cli", "1.0.0");
  await fakeCli(second, "fake-cli", "1.0.0");
  const env = { PATH: [first, second].join(path.delimiter) };
  const [pinned, onPath] = await Promise.all([executableInstallation("OAR_FIXTURE_CACHE_BIN", cli)({ env }), executableInstallation("OAR_FIXTURE_CACHE_BIN", "fake-cli")({ env })]);
  assert.deepEqual(pinned, { kind: "available", via: "executable", command: cli, version: "1.0.0" });
  assert.deepEqual(onPath, { kind: "available", via: "executable", command: cli, version: "1.0.0", shadowed: [path.join(second, "fake-cli")] });
  assert.equal(await runs(first), 1);
});
