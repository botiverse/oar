import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dshInstallMethod } from "../packages/oar/src/runtimes/dsh/install.js";
import { npmInstallPlan } from "../packages/oar/src/shared/install-npm.js";
import { defaultInstallHost, planInstaller, type InstallHost } from "../packages/oar/src/shared/install.js";
import { holdFixtureDeadline } from "./fixtures/fixture-deadline.js";
import { fakeInstall, withDistServer } from "./fixtures/install.js";
import { eventually, gone, reportedProcess } from "./fixtures/process-tree.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "oar-install-abort-"));
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

test("a pre-aborted install rejects with the caller's reason before probing", async () => {
  const reason = new Error("cancelled by host");
  const fake = fakeInstall(dir, "pre-abort", "install");
  const install = planInstaller(async () => { throw new Error("unexpected probe"); }, fake.plan);
  await expect(install({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
});

test("aborting from the first progress event prevents the installer from starting", async () => {
  const fake = fakeInstall(dir, "abort-start", "install");
  const controller = new AbortController();
  const reason = new Error("cancelled at start");
  await expect(planInstaller(fake.probe, fake.plan)({
    signal: controller.signal,
    onProgress: () => { controller.abort(reason); },
  })).rejects.toBe(reason);
  expect(fake.read().ran).toBeUndefined();
});

async function expectWorkerGone(pid: unknown): Promise<void> {
  const worker = reportedProcess(pid);
  expect(await gone(worker)).toBe(true);
}

test.skipIf(process.platform === "win32")("aborting a running installer stops its worker and skips the final probe", async () => {
  const fake = fakeInstall(dir, "abort-worker", "hang");
  const controller = new AbortController();
  const probe = vi.fn(fake.probe);
  const waitForFixture = holdFixtureDeadline();
  const pending = planInstaller(probe, fake.plan)({ signal: controller.signal, timeoutMs: 5000 });
  await waitForFixture(pending, async () => {
    const ready = await eventually(() => fake.read().workerPid !== undefined, 10_000);
    expect(ready).toBe(true);
  }, controller);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await expectWorkerGone(fake.read().workerPid);
  expect(probe).toHaveBeenCalledOnce();
});

test("aborting a streaming Node archive download stops the transfer before the npm stage", async () => {
  vi.stubEnv("OAR_DATA_DIR", dir);
  const controller = new AbortController();
  const reason = new Error("cancel download");
  const archive = "node-v24.24.0-linux-x64.tar.gz";
  await withDistServer((req, res) => {
    if (req.url === "/SHASUMS256.txt") {
      res.end(`${"0".repeat(64)}  ${archive}\n`);
      return;
    }
    res.write("partial archive");
  }, async (baseUrl) => {
    const host: InstallHost = {
      ...defaultInstallHost, platform: "linux", arch: "x64", libc: "glibc",
      locate: (tool) => tool === "tar" ? "/usr/bin/tar" : null, nodeDistBaseUrl: baseUrl,
    };
    const install = planInstaller(async () => ({ kind: "not_found" }), npmInstallPlan(dshInstallMethod, host));
    const stages = new Set<number>();
    await expect(install({
      signal: controller.signal, timeoutMs: 5000,
      onProgress: (event) => {
        stages.add(event.stageIndex);
        if (event.unit === "bytes") { controller.abort(reason); }
      },
    })).rejects.toBe(reason);
    expect([...stages]).toEqual([0]);
  });
});
