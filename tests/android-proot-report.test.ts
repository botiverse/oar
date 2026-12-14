import { expect, test, vi } from "vitest";
import { checkReport, loopbackCheck, publicInstallation, publicRuntimeReport, publicSession, versionToken } from "../experiments/android-proot/probe.js";
import type { Socket } from "node:net";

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
  expect(versionToken(`1.2.3.4 ${MARKER}`)).toBeUndefined();
});

test("loopback checks fail closed within their deadline", async () => {
  const socket = Object.assign(new EventTarget(), { destroy: vi.fn() });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/consistent-type-assertions -- A silent EventTarget simulates a peer that never connects.
  const connect = () => socket as unknown as Socket;
  await expect(loopbackCheck(5, connect)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
  expect(socket.destroy).toHaveBeenCalledOnce();
});
