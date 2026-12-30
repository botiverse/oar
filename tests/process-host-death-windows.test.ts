import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { observeShutdown } from "../experiments/host-death-cleanup/drain.js";
import { checkParent, observeDesktop } from "../experiments/host-death-cleanup/embedded.js";
import { actions, checkCapacity, observePair } from "../experiments/host-death-cleanup/pair.js";
import { observe, prepareSupervisor } from "../experiments/host-death-cleanup/windows-job.js";

// #1523. Check the guarantees and the dedicated-host experiment. Never
// require a leak in the baseline. A runner may already contain its children
// in a job that does not permit breakaway.
describe.skipIf(process.platform !== "win32")("Windows host lifetime", () => {
  let exe = "";
  beforeAll(async () => {
    // Share only the binary. Each observation still owns a new supervisor,
    // host, job (when requested), tool tree and independent sibling.
    const { exe: binary, dispose } = await prepareSupervisor();
    exe = binary;
    return dispose;
  }, 45_000);

  test.each([
    { placement: "acp", detached: false, action: "crash", job: "default" },
    { placement: "cmd", detached: false, action: "dispose", job: "default" },
    { placement: "acp", detached: true, action: "crash", job: "outer" },
    { placement: "cmd", detached: true, action: "crash", job: "outer" },
    { placement: "cmd", detached: true, action: "disconnect", job: "outer" },
  ] as const)("$placement after host $action ($job job, detached=$detached)", async scenario => {
    const result = await observe(exe, scenario);
    expect(result).toEqual({ parentAlive: false, childAlive: false });
  }, 100_000);

  test.each(actions)("two workers with separate jobs at creation (%s)", async action => {
    // The first worker exercises a shell. Its peer must still complete a
    // fresh ACP turn after the first job closes, unless the owner died too.
    await observePair(exe, { placement: "cmd", action });
  }, 125_000);

  test("a full job refuses the worker before it can start any tools", async () => {
    expect(await checkCapacity(exe)).toBe(1816);
  }, 30_000);

  enclosingCases(() => exe);
  shutdownCases(() => exe);

  test("a failed host startup is reported before the observer sends a stop request", async () => {
    // Deliberately omit the required fixture directory. Keep stdin open:
    // the supervisor must notice the early host exit on its own.
    const child = spawn(exe, ["outer", process.execPath], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, OAR_HOST_DEATH_DIR: undefined },
      windowsHide: true, stdio: ["pipe", "ignore", "pipe"], timeout: 30_000,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    const result: unknown[] = await once(child, "close");
    expect(result[0]).toBe(1);
    expect(stderr).toContain("Host exited before the stop request");
  }, 60_000);
});

function enclosingCases(binary: () => string): void {
  test("the enclosing quota applies to admission and to a later tool spawn", async () => {
    // Node can lose the native error number. Check actual execution with
    // one extra slot rather than inferring the cause from a JS error code.
    expect(await checkParent(binary(), 2)).not.toBe("ok");
    expect(await checkParent(binary(), 3)).toBe("ok");
  }, 70_000);

  test("disposing an ACP session spares the desktop helper and the other session", async () => {
    const result = await observeDesktop(binary(), { placement: "acp", action: "dispose" });
    expect(result).toEqual({
      afterDispose: { parentAlive: false, childAlive: false },
      afterPeerTurn: { parentAlive: false, childAlive: false },
      helperAfterDispose: true,
      peerTurn: true,
    });
  }, 125_000);

  test("abrupt desktop exit also ends its detached helper inside the job", async () => {
    const result = await observeDesktop(binary(), { placement: "acp", action: "crash" });
    expect(result.afterDispose).toBeNull();
    expect(result.peerTurn).toBe(false);
  }, 125_000);
}

function shutdownCases(binary: () => string): void {
  test.each([
    { action: "cooperative", phase: "exited", disposed: true, replacementCompleted: true },
    { action: "blocked", phase: "deadline", disposed: false, replacementCompleted: true },
    { action: "linger", phase: "deadline", disposed: true, replacementCompleted: true },
    { action: "startup", phase: "early-exit", disposed: false, replacementCompleted: false },
    { action: "disconnect", phase: "abandoned", disposed: false, replacementCompleted: false },
    { action: "stale", phase: "exited", disposed: true, replacementCompleted: false },
  ] as const)("worker shutdown before replacement ($action)", async ({ action, ...expected }) => {
    const result = await observeShutdown(binary(), { placement: "acp", action });
    // Even a graceful root exit leaves the early detached child. A worker
    // that hangs after disposal also has a new, live child outside the
    // original inventory. Both cases require cleanup of the whole job.
    expect(result).toMatchObject({ ...expected, activeAfter: 0 });
    expect(result.activeBefore).toBeGreaterThanOrEqual(action === "linger" ? 3 : 1);
  }, 125_000);
}
