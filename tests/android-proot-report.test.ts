import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkReport, publicInstallation, publicRuntimeReport, publicSession, versionToken } from "../experiments/android-proot/probe.js";
import { asRecord } from "../packages/oar/src/shared/json.js";

const probeUrl = pathToFileURL(path.join(import.meta.dirname, "../experiments/android-proot/probe.ts")).href;

const MARKER = "SYNTHETIC_SHARE_MARKER /private/launcher/account-secret";

test("serialized reports retain outcomes and structured codes without native text", () => {
  const available = publicRuntimeReport({
    runtime: "codex",
    installation: { kind: "available", via: "executable", command: MARKER, version: `codex-cli 1.2.3 ${MARKER}` },
    elapsedMs: 12,
    session: publicSession("opened_and_disposed"),
  });
  const unsupported = publicRuntimeReport({
    runtime: "codex",
    installation: { kind: "unsupported", code: "unrecognized_executable", via: "executable", command: MARKER, reason: MARKER },
    elapsedMs: 8,
    session: publicSession("failed", MARKER),
  });
  const failures = [
    checkReport("temp", { ok: false, error: MARKER }),
    checkReport("loopbackIpv4", { ok: false, error: MARKER }),
    checkReport("procfs", { ok: false, error: MARKER }),
  ];
  const serialized = JSON.stringify({ available, unsupported, failures });
  expect(serialized).not.toContain(MARKER);
  expect(available).toEqual({
    runtime: "codex",
    installation: { kind: "available", via: "executable", version: "1.2.3" },
    elapsedMs: 12,
    session: "opened_and_disposed",
  });
  expect(unsupported).toEqual({
    runtime: "codex",
    installation: { kind: "unsupported", code: "unrecognized_executable" },
    elapsedMs: 8,
    session: "failed",
  });
  expect(failures).toEqual([
    { ok: false, detail: "temp_failed" },
    { ok: false, detail: "loopbackIpv4_failed" },
    { ok: false, detail: "procfs_failed" },
  ]);
});

test("invalid version banners are omitted and supported prerelease tokens survive", () => {
  expect(publicInstallation({ kind: "available", via: "executable", command: MARKER, version: MARKER })).toEqual({ kind: "available", via: "executable" });
  expect(versionToken("dsh 0.2.2-rc.5")).toBe("0.2.2-rc.5");
  expect(versionToken("codex-cli 0.174.0+build.7")).toBe("0.174.0+build.7");
  expect(versionToken("codex-cli 0.105.0+meta+1.2.3")).toBeUndefined();
  expect(versionToken("codex-cli 0.174.0-PRIVATE-MARKER@example.test")).toBeUndefined();
  expect(versionToken("launcher /private/1.2.3-PRIVATE-MARKER/bin")).toBeUndefined();
  expect(versionToken(`1.2.3.4 ${MARKER}`)).toBeUndefined();
});

test("temporary-directory cleanup failure does not suppress later reports", () => {
  const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { mock } from "node:test";
    mock.module("node:fs/promises", { namedExports: { ...fs, rm: async () => { throw new Error("synthetic cleanup failure"); } } });
    process.argv[1] = ${JSON.stringify(fileURLToPath(probeUrl))};
    process.argv[2] = "pi";
    await import(${JSON.stringify(probeUrl)});
  `], { timeout: 20_000, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  const rows = result.stdout.trim().split("\n").map(line => asRecord(JSON.parse(line)));
  const checks = asRecord(rows[0]?.checks);
  expect(rows.map(row => row?.kind)).toEqual(["host", "runtime"]);
  expect(checks?.temp).toEqual({ ok: false, detail: "temp_failed" });
  expect(checks?.loopbackIpv4).toMatchObject({ ok: true });
  expect(rows[1]?.runtime).toBe("pi");
});
