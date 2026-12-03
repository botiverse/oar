/* oxlint-disable eslint/max-statements -- AST guard collects import aliases and validates call sites in one pass. */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";
import { asRecord, parseJson, type JsonRecord } from "../packages/oar/src/shared/json.js";

const MKDTEMP_NAMES = new Set(["mkdtemp", "mkdtempSync"]);
const FS_MODULES = new Set(["node:fs", "fs", "node:fs/promises", "fs/promises"]);
const ALLOWED_FILES = new Set(["packages/oar/src/shared/private-temp.ts"]);

function directMkdtempCalls(source: string, filename: string): string[] {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const aliases = new Set<string>(MKDTEMP_NAMES);
  const failures: string[] = [];

  const collectImports = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (MKDTEMP_NAMES.has((element.propertyName ?? element.name).text)) {
            aliases.add(element.name.text);
          }
        }
      }
    }
    if (ts.isBindingElement(node) && node.propertyName !== undefined && MKDTEMP_NAMES.has(node.propertyName.getText(file)) && ts.isIdentifier(node.name)) {
      aliases.add(node.name.text);
    }
    ts.forEachChild(node, collectImports);
  };
  collectImports(file);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const direct = (ts.isIdentifier(callee) && aliases.has(callee.text))
        || (ts.isPropertyAccessExpression(callee) && MKDTEMP_NAMES.has(callee.name.text));
      if (direct) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        failures.push(`${filename}:${String(line)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return failures;
}

test("only shared/private-temp.ts may call mkdtemp or mkdtempSync in packages/oar/src and packages/cli/src", () => {
  const roots = ["packages/oar/src", "packages/cli/src"];
  const failures: string[] = [];
  for (const relativeRoot of roots) {
    const root = path.resolve(relativeRoot);
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => /\.[cm]?[jt]sx?$/u.test(name));
    for (const name of files) {
      const normalized = path.posix.join(relativeRoot, name.split(path.sep).join("/"));
      if (!ALLOWED_FILES.has(normalized)) {
        const source = readFileSync(path.join(root, name), "utf8");
        failures.push(...directMkdtempCalls(source, normalized));
      }
    }
  }
  expect(failures).toEqual([]);
});

test.each([
  'import { mkdtemp } from "node:fs/promises"; await mkdtemp("/tmp/x-");',
  'import { mkdtemp as makeDir } from "node:fs/promises"; await makeDir("/tmp/x-");',
  'import * as fs from "node:fs/promises"; await fs.mkdtemp("/tmp/x-");',
  'import fs from "node:fs"; await fs.promises.mkdtemp("/tmp/x-");',
  'import { mkdtempSync } from "node:fs"; mkdtempSync("/tmp/x-");',
  'const { mkdtemp: makeTmp } = require("node:fs/promises"); makeTmp("/tmp/x-");',
])("the guard rejects direct temp-dir creation: %s", (source) => {
  expect(directMkdtempCalls(source, "example.ts")).toHaveLength(1);
});

test("the guard accepts privateTempDir", () => {
  expect(directMkdtempCalls('import { privateTempDir } from "./private-temp.js"; await privateTempDir("oar-x-");', "ok.ts")).toEqual([]);
});

const oarUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/index.ts")).href;
const agyBrowserUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/runtimes/antigravity/login-browser.ts")).href;
const kimiBrowserUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/runtimes/kimi/login-browser.ts")).href;
const limitResetUrl = pathToFileURL(path.join(import.meta.dirname, "../packages/oar/src/runtimes/claude/limit-reset/driver.ts")).href;

interface CallerTmpdirs {
  readonly orient: string;
  readonly agy: string;
  readonly kimi: string;
  readonly opencode: string;
  readonly reset: string;
}

const PROBE_BODY = `
const norm = (p) => { try { return realpathSync(p); } catch { return p; } };
process.env.TMPDIR = tmpdirs.orient;
let orientDir = "";
const okInv = (cwd, items = []) => ({ kind: "ok", view: "discovered", scope: { kind: "workspace", cwd }, observedAt: new Date().toISOString(), partial: false, items });
const stubRuntime = {
  ...claudeRuntime,
  id: "stub",
  installation: async () => ({ kind: "available", via: "executable", command: "/bin/true", version: "1.0.0" }),
  skills: async (_inst, scope) => { orientDir = scope.cwd; return okInv(scope.cwd, [{ name: "s1", description: "d", path: "/x", scope: "user", source: "user" }]); },
  commands: async (_inst, scope) => okInv(scope.cwd),
  mcpServers: async (_inst, scope) => okInv(scope.cwd),
  tools: async (_inst, scope) => okInv(scope.cwd),
  accountUsage: async () => ({ kind: "unsupported" }),
  authStatus: async () => ({ kind: "authenticated" }),
  listModels: async () => ({ kind: "unsupported" }),
  providers: async () => ({ kind: "unsupported" }),
};
const oriented = await orient({ list: () => [stubRuntime], get: (id) => (id === "stub" ? stubRuntime : undefined) }, { timeoutMs: 3000, include: ["customization"] });
process.env.TMPDIR = tmpdirs.agy;
const agy = await antigravityNoBrowserEnv({ PATH: "/usr/bin" });
const agyDir = (agy.env.PATH ?? "").split(path.delimiter)[0] ?? "";
await agy.dispose();
process.env.TMPDIR = tmpdirs.kimi;
const kimi = await kimiLoginBrowser({ PATH: "/usr/bin" });
const kimiDir = (kimi.env.PATH ?? "").split(path.delimiter)[0] ?? "";
await kimi.dispose();
process.env.TMPDIR = tmpdirs.opencode;
const ocSkills = await opencodeRuntime.skills({ via: "executable", command: fakeOpenCode, version: "1.4.0" }, { cwd, env: { HOME: cwd }, timeoutMs: 3000 });
process.env.TMPDIR = tmpdirs.reset;
let resetWorkDir = "";
const driver = createClaudeLimitResetDriver({ platform: "linux", cachedFlags: async () => ({ limitResets: true }), openTerminal: (opts) => { resetWorkDir = opts.cwd; return null; } });
await driver.read({ command: "/bin/true", atFiveHourLimit: false });
console.log(JSON.stringify({
  orientKind: oriented.runtimes[0]?.customization?.kind,
  orientSkills: oriented.runtimes[0]?.customization?.kind === "ok" ? oriented.runtimes[0].customization.value.skills : null,
  orientParent: norm(path.dirname(orientDir)),
  orientPrefix: path.basename(orientDir).startsWith("oar-orient-"),
  orientCleaned: !existsSync(orientDir),
  agyParent: norm(path.dirname(agyDir)),
  agyPrefix: path.basename(agyDir).startsWith("oar-agy-browser-"),
  agyCleaned: !existsSync(agyDir),
  kimiParent: norm(path.dirname(kimiDir)),
  kimiPrefix: path.basename(kimiDir).startsWith("oar-kimi-browser-"),
  kimiCleaned: !existsSync(kimiDir),
  ocSkillsKind: ocSkills.kind,
  ocCreatedTmp: existsSync(tmpdirs.opencode),
  resetParent: norm(path.dirname(resetWorkDir)),
  resetPrefix: path.basename(resetWorkDir).startsWith("oar-claude-limit-reset-"),
  resetCleaned: !existsSync(resetWorkDir),
}));
`;

function runRecoveryProbe(tmpdirs: CallerTmpdirs, fakeOpenCode: string, cwd: string): JsonRecord | null {
  const script = [
    'import { existsSync, realpathSync } from "node:fs";',
    'import path from "node:path";',
    `import { orient, opencodeRuntime, claudeRuntime } from ${JSON.stringify(oarUrl)};`,
    `import { antigravityNoBrowserEnv } from ${JSON.stringify(agyBrowserUrl)};`,
    `import { kimiLoginBrowser } from ${JSON.stringify(kimiBrowserUrl)};`,
    `import { createClaudeLimitResetDriver } from ${JSON.stringify(limitResetUrl)};`,
    `const tmpdirs = ${JSON.stringify(tmpdirs)};`,
    `const fakeOpenCode = ${JSON.stringify(fakeOpenCode)};`,
    `const cwd = ${JSON.stringify(cwd)};`,
    PROBE_BODY,
  ].join("\n");
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    timeout: 20_000,
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const lastLine = result.stdout.trim().split("\n").at(-1) ?? "{}";
  return asRecord(parseJson(lastLine));
}

function expectedRecovery(parents: CallerTmpdirs, ocCreatedTmp: boolean): Record<string, unknown> {
  return {
    orientKind: "ok",
    orientSkills: 1,
    orientParent: parents.orient,
    orientPrefix: true,
    orientCleaned: true,
    agyParent: parents.agy,
    agyPrefix: true,
    agyCleaned: true,
    kimiParent: parents.kimi,
    kimiPrefix: true,
    kimiCleaned: true,
    ocSkillsKind: "ok",
    ocCreatedTmp,
    resetParent: parents.reset,
    resetPrefix: true,
    resetCleaned: true,
  };
}

test.skipIf(process.platform === "win32")("all five callers independently recover when custom TMPDIR is missing or uncreatable", () => {
  const base = path.join(tmpdir(), `oar-test-tmpdir-callers-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`);
  const cwd = path.join(base, "work");
  const fakeOpenCode = path.join(base, "fake-opencode.sh");
  const blockerFile = path.join(base, "not-a-dir");
  const uncreatableTmp = path.join(blockerFile, "child");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(fakeOpenCode, '#!/bin/sh\necho "[]"\n', { mode: 0o700 });
  writeFileSync(blockerFile, "x");
  const realBase = realpathSync(base);
  const missing: CallerTmpdirs = {
    orient: path.join(realBase, "missing-orient", "tmp"),
    agy: path.join(realBase, "missing-agy", "tmp"),
    kimi: path.join(realBase, "missing-kimi", "tmp"),
    opencode: path.join(realBase, "missing-oc", "tmp"),
    reset: path.join(realBase, "missing-reset", "tmp"),
  };
  const fallbackParent = realpathSync("/tmp");
  try {
    expect(runRecoveryProbe(missing, fakeOpenCode, cwd)).toEqual(expectedRecovery(missing, true));
    expect(runRecoveryProbe(
      { orient: uncreatableTmp, agy: uncreatableTmp, kimi: uncreatableTmp, opencode: uncreatableTmp, reset: uncreatableTmp },
      fakeOpenCode,
      cwd,
    )).toEqual(expectedRecovery(
      { orient: fallbackParent, agy: fallbackParent, kimi: fallbackParent, opencode: fallbackParent, reset: fallbackParent },
      false,
    ));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
