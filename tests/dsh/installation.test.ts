import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { dshDesktopExecutableCandidates, dshInstallation } from "../../packages/oar/src/runtimes/dsh/installation.js";

const tempDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeDshWrapper(binDir: string, script: string): string {
  if (process.platform === "win32") {
    const cmd = path.join(binDir, "dsh.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = path.join(binDir, "dsh");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function writeDshFixture(binDir: string, versionOutput = "0.2.2\n"): string {
  mkdirSync(binDir, { recursive: true });
  const script = path.join(binDir, "dsh-fixture.mjs");
  writeFileSync(
    script,
    [
      "const args = process.argv.slice(2);",
      `if (args[0] === '--version') { process.stdout.write(${JSON.stringify(versionOutput)}); process.exit(0); }`,
      String.raw`if (args[0] === '--help') { process.stdout.write('Usage: dsh [options]\n'); process.exit(0); }`,
      "process.exit(2);",
    ].join("\n"),
  );
  return writeDshWrapper(binDir, script);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dshDesktopExecutableCandidates returns Windows and macOS Desktop bundle paths", () => {
  expect(dshDesktopExecutableCandidates("win32", String.raw`C:\Users\alice`, { LOCALAPPDATA: String.raw`D:\AppData` })).toEqual([
    String.raw`D:\AppData\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`,
  ]);
  expect(dshDesktopExecutableCandidates("win32", String.raw`C:\Users\alice`, { LocalAppData: String.raw`E:\Local` })).toEqual([
    String.raw`E:\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`,
  ]);
  expect(dshDesktopExecutableCandidates("win32", String.raw`C:\Users\alice`, {})).toEqual([
    String.raw`C:\Users\alice\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`,
  ]);
  expect(dshDesktopExecutableCandidates("win32", String.raw`C:\Users\alice`, { LOCALAPPDATA: "" })).toEqual([
    String.raw`C:\Users\alice\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`,
  ]);
  expect(dshDesktopExecutableCandidates("darwin", "/Users/alice", {})).toEqual([
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    "/Users/alice/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
  ]);
  expect(dshDesktopExecutableCandidates("linux", "/home/alice", {})).toEqual([]);
});

test.runIf(process.platform === "darwin" && !existsSync("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"))(
  "dshInstallation falls back to the macOS Desktop bundle under ~/Applications when off PATH",
  async () => {
    const home = makeScratchDir("oar-dsh-desktop-");
    const binDir = path.join(home, "Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin");
    const bin = writeDshFixture(binDir);
    expect(await dshInstallation({ env: { HOME: home, PATH: "", OAR_DSH_BIN: "" } })).toEqual({
      kind: "available",
      via: "executable",
      command: bin,
      version: "0.2.2",
    });
  },
);

test.runIf(process.platform === "win32")(
  "dshInstallation falls back to the Windows Desktop bundle under LOCALAPPDATA when off PATH",
  async () => {
    const localAppData = makeScratchDir("oar-dsh-desktop-");
    const binDir = path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin");
    const bin = writeDshFixture(binDir);
    expect(await dshInstallation({ env: { LOCALAPPDATA: localAppData, PATH: "", OAR_DSH_BIN: "" } })).toEqual({
      kind: "available",
      via: "executable",
      command: bin,
      version: "0.2.2",
    });
  },
);
