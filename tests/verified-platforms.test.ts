import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { defaultRuntimes, dshRuntime, orient, RuntimeRegistry, type RuntimePlatform } from "../packages/oar/src/index.js";
import { asRecord, asRecordList } from "../packages/oar/src/shared/json.js";
import { verifiedPlatforms } from "../packages/oar/src/platforms.js";

const runnerPlatform: Readonly<Record<string, RuntimePlatform>> = { "ubuntu-latest": "linux", "macos-latest": "darwin", "windows-latest": "win32" };

function platformsOf(runners: readonly unknown[]): RuntimePlatform[] {
  return runners.flatMap((runner) => {
    const platform = typeof runner === "string" ? runnerPlatform[runner] : undefined;
    return platform === undefined ? [] : [platform];
  });
}

function ciJobs(event: "push" | "pull_request", suite: "behavior" | "acp"): Readonly<Record<string, unknown>>[] {
  const output = execFileSync(process.execPath, [".github/scripts/ci-select.mjs"], {
    encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: undefined, BASE_SHA: "" },
  });
  const matrix = output.split("\n").find(line => line.startsWith(`${suite}=`));
  if (matrix === undefined) { throw new Error(`CI selector omitted the ${suite} matrix`); }
  const jobs: unknown = JSON.parse(matrix.slice(suite.length + 1));
  assert.ok(Array.isArray(jobs));
  return jobs.map((value: unknown) => {
    const job = asRecord(value);
    assert.ok(job);
    return job;
  });
}

function verifiedAcpJobs(): Readonly<Record<string, unknown>>[] {
  const output = execFileSync(process.execPath, [".github/scripts/ci-select.mjs", "verified-acp"], { encoding: "utf8" });
  const jobs: unknown = JSON.parse(output);
  assert.ok(Array.isArray(jobs));
  return jobs.map((value: unknown) => {
    const job = asRecord(value);
    assert.ok(job);
    return job;
  });
}

function dailyBehaviorJobs(): Readonly<Record<string, unknown>>[] {
  const output = execFileSync(process.execPath, [".github/scripts/ci-select.mjs", "shards"], { encoding: "utf8" });
  const shards = asRecord(JSON.parse(output));
  assert.ok(shards);
  return Object.values(shards).flatMap(value => {
    const shard = asRecord(value);
    assert.ok(shard && Array.isArray(shard.entries));
    return asRecordList(shard.entries)
      .filter(job => job.kind === "behavior" || job.kind === "pi-rpc-windows-behavior")
      .map(job => ({ backend: job.backend, os: shard.os }));
  });
}

/** Unpinned SDK behavior jobs, like Bottega, count alongside the pinned executables. */
function behaviorPlatforms(): Map<string, Set<RuntimePlatform>> {
  const platforms = new Map<string, Set<RuntimePlatform>>();
  for (const { backend, os } of [...ciJobs("push", "behavior"), ...dailyBehaviorJobs()]) {
    assert.ok(typeof backend === "string" && typeof os === "string");
    const platform = runnerPlatform[os];
    assert.ok(platform, `Unknown CI runner ${os} for ${backend}`);
    // Pi's CLI RPC and in-process SDK both implement the public pi runtime.
    const id = backend === "pi-rpc-aimock" ? "pi" : backend.replace(/-(?:aimock|native)$/u, "");
    const covered = platforms.get(id) ?? new Set<RuntimePlatform>();
    platforms.set(id, covered.add(platform));
  }
  return platforms;
}

/** Behavior runs on push and in daily shards. ACP uses its verified jobs, except Antigravity in check-native/platform-matrix. */
function evidencedPlatforms(): Map<string, Set<RuntimePlatform>> {
  const platforms = behaviorPlatforms();
  const text = readFileSync(new URL("../.github/runtime-versions.json", import.meta.url), "utf8");
  const manifest = asRecord(JSON.parse(text));
  const entries = asRecord(manifest?.runtimes) ?? manifest ?? {};
  const jobs = verifiedAcpJobs();
  const native = Object.entries(entries).flatMap(([key, value]) => {
    const entry = asRecord(value);
    if (!Array.isArray(entry?.platforms)) { return []; }
    const id = key.replace(/-(?:aimock|native)$/u, "");
    if (entry.suite === "behavior") {
      expect(platforms.get(id), key).toEqual(new Set(platformsOf(entry.platforms)));
    }
    if (entry.suite !== "acp") { return []; }
    const covered = id === "antigravity" ? entry.platforms : entry.platforms.filter((runner: unknown) =>
      jobs.some(job => job.os === runner && (job.suite ?? job.backend) === key));
    return [[id, new Set([...(platforms.get(id) ?? []), ...platformsOf(covered)])] as const];
  });
  return new Map([...platforms, ...native]);
}

test.each(["push", "pull_request"] as const)("the %s ACP gate runs all ACP pins on Linux and keeps Windows OpenCode v2 PR-only", event => {
  const jobs = ciJobs(event, "acp");
  const runners = event === "pull_request" ? ["ubuntu-latest", "windows-latest"] : ["ubuntu-latest"];
  expect(new Set(jobs.map(job => job.os))).toEqual(new Set(runners));
  const linuxOpenCode = jobs.filter(job => job.os === "ubuntu-latest" && (job.suite ?? job.backend) === "opencode-aimock");
  expect(linuxOpenCode.map(job => [job.backend, job.pin ?? job.backend])).toEqual([
    ["opencode-aimock", "opencode-aimock"], ["opencode-v2-aimock", "opencode-cleanup"],
  ]);
  const windowsJobs = jobs.filter(job => job.os === "windows-latest");
  expect(windowsJobs.map(job => [job.backend, job.pin ?? job.backend])).toEqual(
    event === "pull_request" ? [["opencode-v2-aimock", "opencode-cleanup"]] : [],
  );
});

test("every built-in runtime declares exactly the platforms CI (ci.yml + platform-matrix.yml) verifies, and nothing else declares any", () => {
  const evidence = evidencedPlatforms();
  expect(evidence.size).toBeGreaterThan(5);
  for (const runtime of defaultRuntimes.list()) {
    const expected = evidence.get(runtime.id) ?? [];
    expect([...(runtime.verifiedPlatforms ?? [])].toSorted(), runtime.id).toEqual([...expected].toSorted());
  }
  // Pi Durable is constructed outside defaultRuntimes and reads this table directly.
  expect(Object.keys(verifiedPlatforms).toSorted()).toEqual([...evidence.keys()].toSorted());
  for (const [id, declared] of Object.entries(verifiedPlatforms)) {
    expect([...declared].toSorted(), id).toEqual([...(evidence.get(id) ?? [])].toSorted());
  }
});

test("DSH declares the key it reads and every file that can supply it, in precedence order, with no value", () => {
  expect(dshRuntime.credentials).toEqual({
    scope: "single_account",
    management: "external",
    env: [{ name: "DEEPSEEK_API_KEY", purpose: "api_key", secret: true, provider: "deepseek", field: "apiKey" }],
    stores: [
      { kind: "file", directoryEnv: "DSH_HOME", defaultDirectory: ".dsh", path: ".credentials.yaml", overridesEnv: true },
      { kind: "file", relativeTo: "cwd", path: ".env", overridesEnv: false },
      { kind: "file", directoryEnv: "DSH_HOME", defaultDirectory: ".dsh", path: ".env", overridesEnv: false },
    ],
  });
});

test("credential cleanup preserves each runtime's store directory overrides", () => {
  for (const runtime of defaultRuntimes.list()) {
    const env = new Set(runtime.credentials?.env?.map(variable => variable.name));
    for (const store of runtime.credentials?.stores ?? []) {
      for (const name of [store.directoryEnv, ...(store.fallbackDirectoryEnvs ?? [])]) {
        if (name !== undefined) {
          expect(env.has(name), `${runtime.id} ${name}`).toBe(false);
        }
      }
    }
  }
});

test("orient carries platforms and credentials whether or not the runtime is installed", async () => {
  const missing = { ...dshRuntime, installation: async () => ({ kind: "not_found" as const }) };
  const report = await orient(new RuntimeRegistry([missing]));
  expect(report.runtimes[0]).toMatchObject({ verifiedPlatforms: dshRuntime.verifiedPlatforms, credentials: dshRuntime.credentials });
});
