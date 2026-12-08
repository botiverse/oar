import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createMuseInstallPlan } from "../../packages/oar/src/runtimes/muse/install.js";
import { museInstallation } from "../../packages/oar/src/runtimes/muse/installation.js";
import { museCheckUpdate } from "../../packages/oar/src/runtimes/muse/update.js";
import { uuidv7 } from "../../packages/oar/src/runtimes/muse/uuidv7.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const fakeMuse = path.resolve(import.meta.dirname, "fake-muse-serve.mjs");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("discovers executable via OAR_MUSE_BIN and parses Muse Code semver", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-muse-inst-"));
  try {
    const command = fakeAgentBinary(dir, [fakeMuse]);
    const inst = await museInstallation({ env: { OAR_MUSE_BIN: command } });
    expect(inst).toEqual({ kind: "available", via: "executable", command, version: "1.4.25" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installPlan returns official installer on POSIX, refuses missing OAR_MUSE_BIN, and documents PowerShell on Windows", async () => {
  const linuxPlan = createMuseInstallPlan({ platform: "linux", arch: "x64", locate: (tool) => `/usr/bin/${tool}`, unwritable: () => null });
  expect(await linuxPlan({})).toMatchObject({ kind: "plan" });
  vi.stubEnv("OAR_MUSE_BIN", "/nonexistent/custom/muse");
  expect(await linuxPlan({})).toMatchObject({ kind: "unsupported", reason: "configuration" });
  const winPlan = createMuseInstallPlan({ platform: "win32", arch: "x64", locate: () => null, unwritable: () => null });
  expect(await winPlan({})).toMatchObject({ kind: "unsupported", reason: "platform" });
});

test("checkUpdate parses Muse stable channel version and compares semver", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    version: "1.5.0-R9500.2",
    manifest_url: "https://lookaside.facebook.com/manifest.json",
  })));
  const available = await museCheckUpdate({ kind: "available", via: "executable", command: "muse", version: "1.4.25" });
  expect(available).toMatchObject({ kind: "ok", updateAvailable: true, installed: "1.4.25", latest: "1.5.0" });
  const upToDate = await museCheckUpdate({ kind: "available", via: "executable", command: "muse", version: "1.5.0" });
  expect(upToDate).toMatchObject({ kind: "ok", updateAvailable: false, installed: "1.5.0", latest: "1.5.0" });
});

test("checkUpdate reports unavailable on malformed payload or network error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  expect(await museCheckUpdate({ kind: "available", via: "executable", command: "muse", version: "1.4.25" })).toMatchObject({ kind: "unavailable" });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
  expect(await museCheckUpdate({ kind: "available", via: "executable", command: "muse", version: "1.4.25" })).toMatchObject({ kind: "unavailable" });
});

test("uuidv7 produces valid distinct RFC 9562 version 7 UUIDs", () => {
  const first = uuidv7();
  const second = uuidv7();
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(first).not.toBe(second);
});
