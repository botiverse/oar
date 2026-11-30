import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  claudeDesktopCacheExecutables,
  claudeInstallationFor,
  claudeInstalledExecutableCandidates,
} from "../../packages/oar/src/runtimes/claude/installation.js";
import { claudeCheckUpdate, claudeUpgrade } from "../../packages/oar/src/runtimes/claude/update.js";
import { clearInstallationCache } from "../../packages/oar/src/shared/installation.js";

const dirs: string[] = [];
afterEach(() => {
  clearInstallationCache();
  for (const dir of dirs.splice(0)) { rmSync(dir, { recursive: true, force: true }); }
});

function makeHome(): { readonly home: string; readonly cachePath: (ver: string, build: string) => string } {
  const home = mkdtempSync(path.join(tmpdir(), "oar-claude-install-"));
  dirs.push(home);
  return {
    home,
    cachePath: (ver: string, build: string) => path.posix.join(home, "Library", "Application Support", "Claude", "claude-code", ver, build, "claude.app", "Contents", "MacOS", "claude"),
  };
}

function writeFakeCli(file: string, versionOutput: string, mtimeSec?: number): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' '${versionOutput}'; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  if (mtimeSec !== undefined) { utimesSync(file, mtimeSec, mtimeSec); }
  return file;
}

test("claudeDesktopCacheExecutables orders by semver descending then mtime, skips invalid dirs, and caps at 3", () => {
  const { home, cachePath } = makeHome();
  const top = writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)", 100);
  const midNewer = writeFakeCli(cachePath("2.1.100", "build-new"), "2.1.100 (Claude Code)", 300);
  const midOlder = writeFakeCli(cachePath("2.1.100", "build-old"), "2.1.100 (Claude Code)", 200);
  writeFakeCli(cachePath("2.1.9", "older-patch"), "2.1.9 (Claude Code)", 900);
  writeFakeCli(cachePath("staging", "non-semver"), "2.1.999 (Claude Code)", 999);
  writeFakeCli(cachePath("2.1.999", ".hidden-build"), "2.1.999 (Claude Code)", 999);
  expect(claudeDesktopCacheExecutables(home)).toEqual([top, midNewer, midOlder]);
});

test.skipIf(process.platform === "win32")("claudeDesktopCacheExecutables skips non-executable files on POSIX", () => {
  const { home, cachePath } = makeHome();
  const notExec = writeFakeCli(cachePath("2.1.999", "not-exec"), "2.1.999 (Claude Code)");
  chmodSync(notExec, 0o644);
  const valid = writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)");
  expect(claudeDesktopCacheExecutables(home)).toEqual([valid]);
});

function stubDesktopCache(): readonly string[] {
  return ["/desktop/2.1.331/claude"];
}

test("claudeInstalledExecutableCandidates appends Desktop cache copies only on darwin after the native launcher", () => {
  expect(claudeInstalledExecutableCandidates("linux", "/home/oar", stubDesktopCache)).toEqual(["/home/oar/.local/bin/claude"]);
  expect(claudeInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, stubDesktopCache)).toEqual([String.raw`C:\Users\oar\.local\bin\claude.exe`]);
  expect(claudeInstalledExecutableCandidates("darwin", "/Users/oar", stubDesktopCache)).toEqual(["/Users/oar/.local/bin/claude", "/desktop/2.1.331/claude"]);
});

test.skipIf(process.platform === "win32")("claudeInstallationFor('darwin') falls back to Desktop cache and leaves updates to Desktop", async () => {
  const { home, cachePath } = makeHome();
  const cached = writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)");
  const snapshot = await claudeInstallationFor("darwin")({ env: { HOME: home, USERPROFILE: home, PATH: "", OAR_CLAUDE_BIN: null } });
  expect(snapshot).toEqual({ kind: "available", via: "executable", command: cached, version: "2.1.331 (Claude Code)" });
  const ownerDetail = "Claude Desktop installs, verifies and updates this copy";
  if (snapshot.kind !== "available") { throw new Error("expected available snapshot"); }
  expect(await claudeCheckUpdate(snapshot)).toEqual({ kind: "unavailable", reason: "package_manager", detail: ownerDetail });
  expect(await claudeUpgrade(snapshot)).toEqual({ kind: "unsupported", reason: "unsupported_installation", detail: ownerDetail });
});

test.skipIf(process.platform === "win32")("PATH and ~/.local/bin/claude beat Desktop cache in discovery order", async () => {
  const { home, cachePath } = makeHome();
  writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)");
  const localBin = writeFakeCli(path.join(home, ".local", "bin", "claude"), "2.1.320 (Claude Code)");
  const probe = claudeInstallationFor("darwin");
  expect(await probe({ env: { HOME: home, USERPROFILE: home, PATH: "", OAR_CLAUDE_BIN: null } })).toMatchObject({ kind: "available", command: localBin, version: "2.1.320 (Claude Code)" });
  const pathDir = path.join(home, "bin");
  const onPath = writeFakeCli(path.join(pathDir, "claude"), "2.1.292 (Claude Code)");
  expect(await probe({ env: { HOME: home, USERPROFILE: home, PATH: pathDir, OAR_CLAUDE_BIN: null } })).toMatchObject({ kind: "available", command: onPath, version: "2.1.292 (Claude Code)" });
});

test.skipIf(process.platform === "win32")("non-Claude Desktop cache entry is refused as unrecognized_executable and falls through to valid copy", async () => {
  const { home, cachePath } = makeHome();
  const fakeNode = writeFakeCli(cachePath("2.1.331", "bad-copy"), "v22.18.0");
  const probe = claudeInstallationFor("darwin");
  const env = { HOME: home, USERPROFILE: home, PATH: "", OAR_CLAUDE_BIN: null };
  expect(await probe({ env })).toEqual({ kind: "unsupported", code: "unrecognized_executable", via: "executable", command: fakeNode, reason: `${fakeNode} did not identify as Claude Code` });
  const fallback = writeFakeCli(cachePath("2.1.321", "good-copy"), "2.1.321 (Claude Code)");
  expect(await probe({ env })).toEqual({ kind: "available", via: "executable", command: fallback, version: "2.1.321 (Claude Code)" });
});

test("claudeDesktopCacheExecutables handles missing root, directory placeholders, and prerelease semver precedence", () => {
  const { home, cachePath } = makeHome();
  expect(claudeDesktopCacheExecutables(home)).toEqual([]);
  mkdirSync(cachePath("2.1.999", "dir-placeholder"), { recursive: true });
  const pre = writeFakeCli(cachePath("2.1.331-beta.1", "pre-build"), "2.1.331-beta.1 (Claude Code)");
  const stable = writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)");
  const older = writeFakeCli(cachePath("2.1.330", "4262a1273231"), "2.1.330 (Claude Code)");
  expect(claudeDesktopCacheExecutables(home)).toEqual([stable, pre, older]);
});

test.skipIf(process.platform === "win32")("non-Claude PATH falls through to Desktop cache, and OAR_CLAUDE_BIN pins a chosen copy exclusively", async () => {
  const { home, cachePath } = makeHome();
  const pathDir = path.join(home, "bin");
  writeFakeCli(path.join(pathDir, "claude"), "v22.18.0");
  const newer = writeFakeCli(cachePath("2.1.331", "5cdc5c10ac5c"), "2.1.331 (Claude Code)");
  const pinned = writeFakeCli(cachePath("2.1.321", "old-copy"), "2.1.321 (Claude Code)");
  const probe = claudeInstallationFor("darwin");
  expect(await probe({ env: { HOME: home, USERPROFILE: home, PATH: pathDir, OAR_CLAUDE_BIN: null } })).toEqual({ kind: "available", via: "executable", command: newer, version: "2.1.331 (Claude Code)" });
  expect(await probe({ env: { HOME: home, USERPROFILE: home, PATH: pathDir, OAR_CLAUDE_BIN: pinned } })).toEqual({ kind: "available", via: "executable", command: pinned, version: "2.1.321 (Claude Code)" });
});
