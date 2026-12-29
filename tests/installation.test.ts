import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vitest";
import { claudeInstallation, claudeInstalledExecutableCandidates } from "../packages/oar/src/runtimes/claude/installation.js";
import { codexInstallation, codexInstalledExecutableCandidates } from "../packages/oar/src/runtimes/codex/installation.js";
import { cursorInstallation, cursorInstallationFor } from "../packages/oar/src/runtimes/cursor/installation.js";
import {
  grokInstallation,
  grokInstalledExecutableCandidates,
} from "../packages/oar/src/runtimes/grok/installation.js";
import {
  kimiInstallation,
  kimiInstalledExecutableCandidates,
} from "../packages/oar/src/runtimes/kimi/installation.js";
import { executableInstallation, locateOnPath } from "../packages/oar/src/shared/installation.js";
import { piInstallation } from "../packages/oar/src/runtimes/pi/installation.js";

async function withEnv<T>(
  overrides: Record<string, string>,
  body: () => Promise<T>,
): Promise<T> {
  const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

const nodeOnPath = locateOnPath("node")?.command;
// Just the folder of the node that runs, so the machine's other node copies
// (tests/installation-shadowed.test.ts covers those) stay out of the snapshot.
const nodeOnlyPath = { PATH: path.dirname(nodeOnPath ?? process.execPath) };

test("executable installation resolves bare names on PATH", async () => {
  const onPath = await withEnv(nodeOnlyPath, async () => executableInstallation("OAR_FIXTURE_BIN", "node")());
  assert.deepEqual(onPath, { kind: "available", via: "executable", command: nodeOnPath, version: process.version });

  const absent = await executableInstallation("OAR_FIXTURE_BIN", "oar-fixture-missing")();
  assert.equal(absent.kind, "not_found");
});

test("a missing fallback path contributes no candidate", async () => {
  const snapshot = await executableInstallation(
    "OAR_FIXTURE_BIN",
    "oar-fixture-missing",
    ["/nonexistent/oar-fixture", process.execPath],
  )();
  assert.deepEqual(snapshot, {
    kind: "available",
    via: "executable",
    command: process.execPath,
    version: process.version,
  });
});

test("executable installation evaluates fallback factories at probe time", async () => {
  let fallback = "/nonexistent/oar-fixture";
  const installation = executableInstallation(
    "OAR_FIXTURE_BIN",
    "oar-fixture-missing",
    () => [fallback],
  );
  fallback = process.execPath;

  assert.deepEqual(await installation(), {
    kind: "available",
    via: "executable",
    command: process.execPath,
    version: process.version,
  });
});

test("a pinned env var is exclusive and must exist as given", async () => {
  const installation = executableInstallation("OAR_FIXTURE_BIN", "node");
  const pinnedMissing = await withEnv(
    { OAR_FIXTURE_BIN: "/nonexistent/oar-fixture" },
    async () => installation(),
  );
  assert.equal(pinnedMissing.kind, "not_found");

  const pinned = await withEnv(
    { OAR_FIXTURE_BIN: process.execPath },
    async () => installation(),
  );
  assert.deepEqual(pinned, {
    kind: "available",
    via: "executable",
    command: process.execPath,
    version: process.version,
  });
});

test("a pinned env var does not evaluate fallback factories", async () => {
  let evaluated = false;
  const installation = executableInstallation(
    "OAR_FIXTURE_BIN",
    "node",
    () => {
      evaluated = true;
      return [];
    },
  );
  const snapshot = await withEnv(
    { OAR_FIXTURE_BIN: process.execPath },
    async () => installation(),
  );

  assert.equal(evaluated, false);
  assert.deepEqual(snapshot, {
    kind: "available",
    via: "executable",
    command: process.execPath,
    version: process.version,
  });
});

test("grok candidates match the official script and npm layouts", () => {
  assert.deepEqual(
    grokInstalledExecutableCandidates("linux", "/home/oar", {
      GROK_BIN_DIR: "/opt/grok-cli",
      GROK_HOME: "/var/lib/grok",
    }),
    [
      "/opt/grok-cli/grok",
      "/var/lib/grok/bin/grok",
      "/home/oar/.grok/bin/grok",
    ],
  );
  assert.deepEqual(
    grokInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, {
      GROK_BIN_DIR: String.raw`D:\Grok CLI`,
      GROK_HOME: String.raw`D:\Grok Home`,
    }),
    [
      String.raw`D:\Grok CLI\grok.exe`,
      String.raw`D:\Grok Home\bin\grok.exe`,
      String.raw`C:\Users\oar\.grok\bin\grok.exe`,
    ],
  );
});

test("kimi candidates match the official native-installer layouts", () => {
  assert.deepEqual(
    kimiInstalledExecutableCandidates("darwin", "/Users/oar", {
      KIMI_INSTALL_DIR: "/opt/kimi-code",
    }),
    [
      "/opt/kimi-code/bin/kimi",
      "/Users/oar/.kimi-code/bin/kimi",
      "kimi-code",
    ],
  );
  assert.deepEqual(
    kimiInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, {
      KIMI_INSTALL_DIR: String.raw`D:\Kimi Code`,
    }),
    [
      String.raw`D:\Kimi Code\bin\kimi.exe`,
      String.raw`C:\Users\oar\.kimi-code\bin\kimi.exe`,
      "kimi-code",
    ],
  );
});

test("claude candidates are the native installer's launcher", () => {
  assert.deepEqual(claudeInstalledExecutableCandidates("linux", "/home/oar"), ["/home/oar/.local/bin/claude"]);
  assert.deepEqual(claudeInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`), [String.raw`C:\Users\oar\.local\bin\claude.exe`]);
});

const darwinCodexBundleCandidates = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  "/Users/oar/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Users/oar/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Users/oar/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
  "/Users/oar/Applications/Codex.app/Contents/Resources/codex",
];

test("codex candidates are the desktop app bundles, then the standalone installer's launcher; on Windows npm's global shim, then the desktop CLI", () => {
  assert.deepEqual(codexInstalledExecutableCandidates("linux", "/home/oar", { CODEX_INSTALL_DIR: "/opt/codex/bin" }), [
    "/opt/codex/bin/codex",
    "/home/oar/.local/bin/codex",
  ]);
  assert.deepEqual(codexInstalledExecutableCandidates("darwin", "/Users/oar", {}), [...darwinCodexBundleCandidates, "/Users/oar/.local/bin/codex"]);
  assert.deepEqual(codexInstalledExecutableCandidates("darwin", "/Users/oar", { CODEX_INSTALL_DIR: "/opt/codex/bin" }), [...darwinCodexBundleCandidates, "/opt/codex/bin/codex", "/Users/oar/.local/bin/codex"]);
  assert.deepEqual(codexInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, {}), [
    String.raw`C:\Users\oar\AppData\Roaming\npm\codex.cmd`,
    String.raw`C:\Users\oar\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`C:\Users\oar\AppData\Local\OpenAI\Codex\bin\codex.exe`,
  ]);
  assert.deepEqual(codexInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, { AppData: String.raw`D:\roam`, LocalAppData: String.raw`D:\local` }), [
    String.raw`D:\roam\npm\codex.cmd`,
    String.raw`D:\local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`D:\local\OpenAI\Codex\bin\codex.exe`,
    String.raw`C:\Users\oar\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`C:\Users\oar\AppData\Local\OpenAI\Codex\bin\codex.exe`,
  ]);
  // The same folder written with forward slashes, a dot segment and a trailing separator is searched once.
  assert.deepEqual(codexInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, { LOCALAPPDATA: "c:/users/oar/./AppData/Local/", USERPROFILE: "C:\\Users\\oar\\" }).filter((candidate) => candidate.endsWith(String.raw`Codex\bin\codex.exe`)), [
    String.raw`c:\users\oar\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`c:\users\oar\AppData\Local\OpenAI\Codex\bin\codex.exe`,
  ]);
  // LOCALAPPDATA naming another profile: the user's own profile is still searched, each root once.
  assert.deepEqual(codexInstalledExecutableCandidates("win32", String.raw`C:\Users\oar`, { LOCALAPPDATA: String.raw`C:\Windows\System32\config\systemprofile\AppData\Local`, USERPROFILE: String.raw`c:\users\OAR` }).filter((candidate) => candidate.endsWith(String.raw`Codex\bin\codex.exe`)), [
    String.raw`C:\Windows\System32\config\systemprofile\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`C:\Windows\System32\config\systemprofile\AppData\Local\OpenAI\Codex\bin\codex.exe`,
    String.raw`c:\users\OAR\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe`,
    String.raw`c:\users\OAR\AppData\Local\OpenAI\Codex\bin\codex.exe`,
  ]);
});

test("readiness gates each candidate", async () => {
  const ready = await withEnv(nodeOnlyPath, async () => executableInstallation(
    "OAR_FIXTURE_BIN",
    "node",
    [],
    ["--version"],
  )());
  assert.deepEqual(ready, { kind: "available", via: "executable", command: nodeOnPath, version: process.version });

  // Node rejects the app-server-style subcommand, so the probe is unsupported.
  const unsupported = await executableInstallation("OAR_FIXTURE_BIN", "node", [], ["oar-fixture-subcommand", "--help"])();
  assert.deepEqual(unsupported, { kind: "unsupported", code: "readiness_failed", via: "executable", command: nodeOnPath, reason: "oar-fixture-subcommand --help failed" });
});

test("claude and codex refuse non-vendor executables pinned through their env vars", async () => {
  const claude = await withEnv({ OAR_CLAUDE_BIN: process.execPath }, async () => claudeInstallation());
  assert.deepEqual(claude, { kind: "unsupported", code: "unrecognized_executable", via: "executable", command: process.execPath, reason: `${process.execPath} did not identify as Claude Code` });

  const codex = await withEnv({ OAR_CODEX_BIN: process.execPath }, async () => codexInstallation());
  assert.deepEqual(codex, { kind: "unsupported", code: "readiness_failed", via: "executable", command: process.execPath, reason: "app-server --help failed" });
});

test("grok and kimi gate their ACP entrypoints", async () => {
  const grok = await withEnv({ OAR_GROK_BIN: process.execPath }, async () => grokInstallation());
  assert.deepEqual(grok, { kind: "unsupported", code: "readiness_failed", via: "executable", command: process.execPath, reason: "agent stdio --help failed" });

  const kimi = await withEnv({ OAR_KIMI_BIN: process.execPath }, async () => kimiInstallation());
  assert.deepEqual(kimi, { kind: "unsupported", code: "readiness_failed", via: "executable", command: process.execPath, reason: "acp --help failed" });
});

test("pi installation reports a versionless bundled availability", async () => {
  const snapshot = await piInstallation();
  assert.deepEqual(snapshot, { kind: "available", via: "bundled" });
});

test("cursor is the host's SDK, where its native package exists", async () => {
  assert.deepEqual(await cursorInstallation(), { kind: "available", via: "bundled" });
  assert.deepEqual(await cursorInstallationFor("win32", "arm64")(), {
    kind: "unsupported",
    code: "unsupported_platform",
    reason: "@cursor/sdk has no native package for win32-arm64",
  });
});
