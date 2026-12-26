/* oxlint-disable import/max-dependencies, eslint/max-statements -- Cross-runtime timer boundary regressions and contract guards live together. */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, expect, test } from "vitest";
import { antigravityRuntime, kimiRuntime, promptAndWait } from "../packages/oar/src/index.js";
import { claudeUpdateCheck } from "../packages/oar/src/runtimes/claude/update.js";
import { factoryCheckUpdate } from "../packages/oar/src/runtimes/factory/update.js";
import { createOpencodeProviderAuth } from "../packages/oar/src/runtimes/opencode/provider-auth.js";
import { opencodeUpgrade } from "../packages/oar/src/runtimes/opencode/upgrade.js";
import { piRpcReadTimeout } from "../packages/oar/src/runtimes/pi/rpc/read.js";
import { qwenProviderAuth } from "../packages/oar/src/runtimes/qwen/provider-auth-rpc.js";
import { assertQueryTimeout } from "../packages/oar/src/shared/executable/query.js";
import { runExecutable } from "../packages/oar/src/shared/executable/run.js";
import { manualCompaction } from "../packages/oar/src/shared/manual-compaction.js";
import { createSessionKernel } from "../packages/oar/src/shared/session-kernel.js";
import { MAX_TIMER_MS } from "../packages/oar/src/shared/timer.js";
import { upgradeExecutable } from "../packages/oar/src/shared/update.js";
import { startMockSession } from "../sea-trial/fixtures/mock-session.js";
import { writeFakeNodeBin } from "./fixtures/fake-node-bin.js";

const OVERFLOW_TIMEOUTS = [MAX_TIMER_MS + 1, Number.MAX_SAFE_INTEGER] as const;
const INVALID_POSITIVE_TIMEOUTS = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, ...OVERFLOW_TIMEOUTS] as const;
const fakeExecutable = { kind: "available", via: "executable", command: "/nonexistent/tool", version: "1.0.0" } as const;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function recordingFakeBinary(name: string): { readonly command: string; readonly marker: string } {
  const dir = mkdtempSync(path.join(tmpdir(), `oar-timer-${name}-`));
  tempDirs.push(dir);
  const marker = path.join(dir, "invoked");
  const command = writeFakeNodeBin(
    dir,
    name,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nprocess.exit(0);\n`,
  );
  return { command, marker };
}

test("assertQueryTimeout, piRpcReadTimeout, and qwenProviderAuth reject values exceeding MAX_TIMER_MS", () => {
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    expect(() => { assertQueryTimeout(timeoutMs); }).toThrow(RangeError);
    expect(() => piRpcReadTimeout({ cwd: process.cwd(), timeoutMs })).toThrow(RangeError);
    expect(() => qwenProviderAuth(fakeExecutable, { cwd: process.cwd(), timeoutMs })).toThrow(RangeError);
  }
  expect(() => { assertQueryTimeout(MAX_TIMER_MS); }).not.toThrow();
  expect(piRpcReadTimeout({ cwd: process.cwd(), timeoutMs: MAX_TIMER_MS })).toBe(MAX_TIMER_MS);
});

test("skills readers and runExecutable reject values exceeding MAX_TIMER_MS", async () => {
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(antigravityRuntime.skills(fakeExecutable, { cwd: process.cwd(), timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    await expect(kimiRuntime.skills(fakeExecutable, { cwd: process.cwd(), timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each overflow boundary independently.
    const ran = await runExecutable(process.execPath, ["-e", "process.exit(0)"], { timeoutMs });
    expect(ran.ok).toBe(false);
    expect(ran.diagnostics?.error?.code).toBe("ERR_OUT_OF_RANGE");
  }
});

test("manualCompaction rejects timeoutMs exceeding MAX_TIMER_MS", async () => {
  const kernel = createSessionKernel("timer-bounds");
  const compaction = manualCompaction(kernel, {
    busy: () => false,
    busyReason: "busy",
    create: () => ({ start: () => {}, observe: () => null }),
  });
  for (const timeoutMs of OVERFLOW_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each boundary value independently.
    await expect(compaction.compact({ timeoutMs })).rejects.toThrow(RangeError);
  }
});

test("promptAndWait rejects invalid or overflowing timeoutMs before prompting and keeps zero-delay interruption", async () => {
  const session = await startMockSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  try {
    for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, ...OVERFLOW_TIMEOUTS]) {
      // oxlint-disable-next-line no-await-in-loop -- Verify each invalid timeout rejects before prompting.
      await expect(promptAndWait(session, "should not run", { timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(session.records().filter((record) => record.kind === "request" && record.body.kind === "prompt")).toHaveLength(0);
    const zero = await promptAndWait(session, "hang", { timeoutMs: 0 });
    expect(zero.kind).toBe("interrupted");
  } finally {
    await session.dispose();
  }
});

test("upgradeExecutable, claudeUpdateCheck, factoryCheckUpdate, and opencodeUpgrade reject invalid timeoutMs up front", async () => {
  const { command, marker } = recordingFakeBinary("update-guard");
  const installed = { kind: "available", via: "executable", command, version: "2.0.0" } as const;
  let checkCalled = false;
  const check = claudeUpdateCheck({
    releases: "http://127.0.0.1:1/releases",
    npm: "http://127.0.0.1:1/npm",
    configDir: () => path.dirname(command),
    globalConfig: () => path.join(path.dirname(command), "claude.json"),
    systemPackageManager: async () => { await Promise.resolve(); checkCalled = true; return null; },
  });
  const neverCalledCheck = async () => {
    await Promise.resolve();
    checkCalled = true;
    return { kind: "ok", installed: "2.0.0", latest: "2.0.0", updateAvailable: false, source: "test" } as const;
  };
  for (const timeoutMs of INVALID_POSITIVE_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Verify each boundary rejects before running probes.
    await expect(upgradeExecutable(installed, { check: neverCalledCheck, args: ["update"] }, { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Verify each boundary rejects before package-manager or network probes.
    await expect(check(installed, { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Verify each boundary rejects before spawning droid.
    await expect(factoryCheckUpdate(installed, { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Verify opencodeUpgrade rejects with RangeError instead of returning failed.
    await expect(opencodeUpgrade(installed, { timeoutMs })).rejects.toThrow(RangeError);
  }
  expect(checkCalled).toBe(false);
  expect(existsSync(marker)).toBe(false);
});

test("createOpencodeProviderAuth rejects invalid timeoutMs, loginTimeoutMs, and idleMs before spawning", async () => {
  const { command, marker } = recordingFakeBinary("opencode-auth-guard");
  const installed = { kind: "available", via: "executable", command, version: "2.2.7" } as const;
  for (const timeoutMs of INVALID_POSITIVE_TIMEOUTS) {
    // oxlint-disable-next-line no-await-in-loop -- Check each timeoutMs boundary.
    await expect(createOpencodeProviderAuth(installed, { timeoutMs })).rejects.toThrow(RangeError);
    // oxlint-disable-next-line no-await-in-loop -- Check each loginTimeoutMs boundary.
    await expect(createOpencodeProviderAuth(installed, { loginTimeoutMs: timeoutMs })).rejects.toThrow(RangeError);
  }
  for (const idleMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, ...OVERFLOW_TIMEOUTS]) {
    // oxlint-disable-next-line no-await-in-loop -- Check each idleMs boundary.
    await expect(createOpencodeProviderAuth(installed, { idleMs })).rejects.toThrow(RangeError);
  }
  expect(existsSync(marker)).toBe(false);
});

const COVERED_CONTRACT_TIMER_OPTIONS: readonly string[] = [
  "account-usage.ts:AccountUsageReadOptions.timeoutMs",
  "account-usage.ts:LimitResetInspectOptions.timeoutMs",
  "account-usage.ts:LimitResetOptions.timeoutMs",
  "compaction.ts:CompactionOptions.timeoutMs",
  "dictation.ts:DictationOptions.timeoutMs",
  "dictation.ts:TranscribeOptions.timeoutMs",
  "install.ts:InstallOptions.timeoutMs",
  "installation.ts:InstallationProbeOptions.timeoutMs",
  "inventory.ts:InventoryOptions.timeoutMs",
  "list-models.ts:ListModelsOptions.timeoutMs",
  "login.ts:AuthStatusOptions.timeoutMs",
  "login.ts:LoginOptions.timeoutMs",
  "login.ts:LogoutOptions.timeoutMs",
  "open-step.ts:OpenStep.timeoutMs", // Observed only.
  "orientation.ts:OrientOptions.timeoutMs",
  "provider-auth.ts:ProviderAuthReadOptions.timeoutMs",
  "runtime.ts:RefusedSessionOptions.openReadbackTimeoutMs", // Refusal metadata.
  "runtime.ts:RefusedSessionOptions.resumeCwdPageTimeoutMs", // Refusal metadata.
  "runtime.ts:ResumedSessionOptions.openReadbackTimeoutMs", // Resume metadata.
  "runtime.ts:ResumedSessionOptions.resumeCwdPageTimeoutMs", // Resume metadata.
  "session-options.ts:SessionOptions.openReadbackTimeoutMs",
  "session-options.ts:SessionOptions.resumeCwdPageTimeoutMs",
  "session.ts:EventsOptions.coalesceText.maxHoldMs",
  "shell-environment.ts:UserShellEnvironmentOptions.timeoutMs",
  "side-question.ts:SideQuestionOptions.timeoutMs",
  "update.ts:UpdateCheckOptions.timeoutMs",
  "update.ts:UpgradeOptions.timeoutMs",
];

function collectTimerOptionKeys(
  checker: ts.TypeChecker,
  found: Set<string>,
  node: { readonly type: ts.Type; readonly prefix: string; readonly depth: number },
): void {
  if (node.depth > 3) { return; }
  if (node.type.isUnion()) {
    for (const part of node.type.types) {
      collectTimerOptionKeys(checker, found, { type: part, prefix: node.prefix, depth: node.depth + 1 });
    }
    return;
  }
  for (const prop of node.type.getProperties()) {
    const name = prop.getName();
    if (name === "timeoutMs" || name.endsWith("TimeoutMs") || name === "maxHoldMs") {
      found.add(`${node.prefix}.${name}`);
    } else if (name === "coalesceText" && prop.valueDeclaration !== undefined) {
      collectTimerOptionKeys(checker, found, {
        type: checker.getTypeOfSymbolAtLocation(prop, prop.valueDeclaration),
        prefix: `${node.prefix}.${name}`,
        depth: node.depth + 1,
      });
    }
  }
}

test("contract guard: every public contracts timeoutMs/maxHoldMs option is registered for timer-bounds review", () => {
  const contractsDir = path.resolve("packages/oar/src/contracts");
  const files = readdirSync(contractsDir).filter((name) => name.endsWith(".ts")).map((name) => path.join(contractsDir, name));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const discovered = new Set<string>();
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (source !== undefined) {
      const base = path.basename(file);
      for (const stmt of source.statements) {
        if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword) === true) {
          collectTimerOptionKeys(checker, discovered, { type: checker.getTypeAtLocation(stmt), prefix: `${base}:${stmt.name.text}`, depth: 0 });
        }
      }
    }
  }
  expect([...discovered].toSorted()).toEqual(COVERED_CONTRACT_TIMER_OPTIONS);
});

function listNonCommunityTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "community") { out.push(...listNonCommunityTsFiles(full)); }
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("source guard: MAX_TIMER_MS literal 2_147_483_647 is defined only in shared/timer.ts", () => {
  const srcRoot = path.resolve("packages/oar/src");
  const timerFile = path.join(srcRoot, "shared", "timer.ts");
  const offenders = listNonCommunityTsFiles(srcRoot)
    .filter((file) => file !== timerFile && /\b(?:2_147_483_647|2147483647)\b/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(srcRoot, file));
  expect(offenders).toEqual([]);
});
