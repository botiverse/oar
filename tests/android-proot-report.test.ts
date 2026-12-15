import { afterEach, expect, test, vi } from "vitest";
import { checkReport, loopbackCheck, publicInstallation, publicRuntimeReport, publicSession, versionToken } from "../experiments/android-proot/probe.js";
import net, { type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

afterEach(() => { vi.restoreAllMocks(); });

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
  await expect(loopbackCheck(100, connect)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
  expect(socket.destroy).toHaveBeenCalledOnce();
});

test("a late listener is closed and does not prevent subsequent probes", async () => {
  const captured: { server?: net.Server; bound?: Promise<unknown[]>; closed?: Promise<unknown[]> } = {};
  // oxlint-disable-next-line typescript/unbound-method -- The original overload is invoked with the delayed server below.
  const { listen } = net.Server.prototype;
  const createServer = (): net.Server => {
    const server = net.createServer();
    captured.server = server;
    captured.bound = once(server, "listening");
    captured.closed = once(server, "close");
    vi.spyOn(server, "listen").mockImplementation(function delayedListen(this: net.Server, ...args) {
      setTimeout(() => { listen.apply(this, args); }, 120).unref();
      return this;
    });
    return server;
  };
  await expect(loopbackCheck(60, net.createConnection, createServer)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
  await Promise.all([captured.bound, captured.closed]);
  expect({ listening: captured.server?.listening, listeners: captured.server?.listenerCount("listening") }).toEqual({ listening: false, listeners: 0 });
  await expect(loopbackCheck(100)).resolves.toMatchObject({ ok: true });
});

test("a stalled close returns the fixed failure and later probes still run", async () => {
  const stalled = net.createServer();
  const close = vi.spyOn(stalled, "close").mockImplementation(() => stalled);
  await expect(loopbackCheck(100, net.createConnection, () => stalled)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
  await expect(loopbackCheck(100)).resolves.toMatchObject({ ok: true });
  close.mockRestore();
  const closed = once(stalled, "close");
  stalled.close();
  await closed;
});

// oxlint-disable-next-line eslint/max-statements -- Both synchronous failures must be checked for late rejections.
test("synchronous listen and close errors do not escape or leave unhandled rejections", async () => {
  const unhandled = vi.fn();
  const recordUnhandled = (): void => { unhandled(); };
  process.on("unhandledRejection", recordUnhandled);
  try {
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(() => { throw new Error(MARKER); });
    await expect(loopbackCheck(100)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
    vi.restoreAllMocks();
    await expect(loopbackCheck(100)).resolves.toMatchObject({ ok: true });
    vi.spyOn(net.Server.prototype, "close").mockImplementation(() => { throw new Error(MARKER); });
    await expect(loopbackCheck(100)).resolves.toEqual({ ok: false, detail: "loopbackIpv4_failed" });
    await delay(20);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", recordUnhandled);
    vi.restoreAllMocks();
  }
});
