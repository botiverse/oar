import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { vibeAcpArgs, vibeAcpProfile } from "../../packages/oar/src/community/vibe/session.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";

const fakeVibeScript = fileURLToPath(new URL("fake-acp-vibe.mjs", import.meta.url));
export const startFakeVibe = acpSession({ ...vibeAcpProfile, args: () => [fakeVibeScript, ...vibeAcpArgs()] });
export const fakeExecutable = { kind: "available", via: "executable", command: process.execPath } as const;

export function scratchDir(prefix: string): string {
  const created = mkdtempSync(path.join(tmpdir(), prefix));
  const dir = realpathSync(created);
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return dir;
}

/** What the fake agent reads from its environment: its call log, the cwd it lists for the session, and its switches. */
interface FakeEnv extends Readonly<Record<string, string>> {
  readonly FAKE_VIBE_CALL_LOG: string;
  readonly FAKE_VIBE_SESSION_CWD: string;
}
type FakeOptions = SessionOptions & { readonly env: FakeEnv };

/** Options for the fake agent: a scratch cwd it lists for the session, a call log, and the agent's switches. */
export function fakeOptions(switches: Readonly<Record<string, string>> = {}, extra: Partial<SessionOptions> = {}): FakeOptions {
  const dir = scratchDir("oar-vibe-fake-");
  return { cwd: dir, ...extra, env: { FAKE_VIBE_CALL_LOG: path.join(dir, "calls.txt"), FAKE_VIBE_SESSION_CWD: dir, ...switches } };
}

export function calls(options: FakeOptions): readonly string[] {
  return readFileSync(options.env.FAKE_VIBE_CALL_LOG, "utf8").trim().split("\n");
}

export async function withSession(options: SessionOptions, check: (session: Session) => Promise<void> | void): Promise<void> {
  const session = await startFakeVibe(fakeExecutable, options);
  try {
    await check(session);
  } finally {
    await session.dispose();
  }
}

/** A `vibe-acp` command that is the fake agent: the listing spawns the command with no arguments. */
export function fakeVibeCommand(): { readonly dir: string; readonly command: string } {
  const dir = scratchDir("oar-vibe-fake-bin-");
  if (process.platform === "win32") {
    const cmd = path.join(dir, "vibe-acp.cmd");
    // Avoid encoding the checkout path in a batch file read in the OEM code page.
    copyFileSync(fakeVibeScript, path.join(dir, "peer.mjs"));
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "%~dp0peer.mjs" %*\r\n`);
    return { dir, command: cmd };
  }
  const command = path.join(dir, "vibe-acp");
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${fakeVibeScript}" "$@"\n`);
  chmodSync(command, 0o755);
  return { dir, command };
}
