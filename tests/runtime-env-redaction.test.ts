/* oxlint-disable eslint/max-statements -- Each test sets up a fake executable or synthetic runtime and verifies redaction invariants. */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import ts from "typescript";
import { afterEach, expect, test } from "vitest";
import { codexRuntime, type ProviderLoginEvent, type ProviderLoginPrompt } from "../packages/oar/src/index.js";
import { defineRedactedRuntime } from "../packages/oar/src/shared/runtime.js";

const tempDirs: string[] = [];
const bundled = { kind: "available", via: "bundled" } as const;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(async (dir) => { await rm(dir, { recursive: true, force: true }); }));
});

async function writeScriptBinary(name: string, body: string): Promise<{ readonly dir: string; readonly command: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), `oar-${name}-redaction-`));
  tempDirs.push(dir);
  const script = path.join(dir, `${name}.mjs`);
  await writeFile(script, body, "utf8");
  if (process.platform === "win32") {
    const cmd = path.join(dir, `${name}.cmd`);
    await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
    return { dir, command: cmd };
  }
  const bin = path.join(dir, name);
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
  await chmod(bin, 0o755);
  return { dir, command: bin };
}

const BOTTEGA_SECRET = "sk-bottega-env-canary-12345678";
const BEDROCK_SECRET = "bedrock-env-canary-87654321";
const HEADER_BEARER = "sk-header-env-canary-11223344";
const PROXY_PASS = "proxy-env-canary-55667788";
const PROXY_URL = `http://user:${PROXY_PASS}@proxy.local:8080`;
const SECRET_ENV = {
  BOTTEGA_KEY_TEST: BOTTEGA_SECRET,
  AWS_BEARER_TOKEN_BEDROCK: BEDROCK_SECRET,
  ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${HEADER_BEARER}`,
  HTTP_PROXY: PROXY_URL,
} as const;
const ALL_SECRETS = [BOTTEGA_SECRET, BEDROCK_SECRET, HEADER_BEARER, PROXY_PASS, PROXY_URL] as const;

test("defineRedactedRuntime redacts installation, limit-reset, logout, login (including interaction callbacks), and sideQuestion", async () => {
  const seenEvents: ProviderLoginEvent[] = [];
  const seenPrompts: ProviderLoginPrompt[] = [];
  const promptSignal = new AbortController().signal;
  const runtime = defineRedactedRuntime({
    id: "synthetic-all-env-methods",
    session: async () => { await Promise.resolve(); throw new Error("unused"); },
    installation: async () => { await Promise.resolve(); return { kind: "available", via: "executable", command: "/bin/tool", version: `1.0.0-${BOTTEGA_SECRET}` }; },
    redeemLimitReset: async () => { await Promise.resolve(); throw new Error(`redeem failed ${BOTTEGA_SECRET}`, { cause: { proxy: PROXY_URL } }); },
    inspectLimitResets: async () => {
      await Promise.resolve();
      return { kind: "inspected", resets: [{ id: "weekly", state: "available", expiresText: `use ${BEDROCK_SECRET}` }], version: `2.1-${BOTTEGA_SECRET}` };
    },
    logout: async () => { await Promise.resolve(); return { kind: "failed", reason: "rejected", detail: `logout failed ${HEADER_BEARER} ${PROXY_URL}` }; },
    login: async (_installation, interaction) => {
      await Promise.resolve();
      interaction.onEvent({ kind: "info", message: `status ${BOTTEGA_SECRET} ${PROXY_URL}` });
      interaction.onEvent({ kind: "auth_url", url: `https://auth.example.test/?p=${PROXY_PASS}`, instructions: `use ${BEDROCK_SECRET}` });
      await interaction.prompt({ kind: "manual_code", message: `paste code for ${HEADER_BEARER}`, placeholder: PROXY_URL, signal: promptSignal });
      return { kind: "failed", reason: "rejected", detail: `login failed ${BOTTEGA_SECRET} ${PROXY_URL}` };
    },
    sideQuestion: async () => { await Promise.resolve(); return { kind: "ok", answer: `answer ${BOTTEGA_SECRET} ${PROXY_URL}` }; },
  });

  const placed = runtime.withPlacement("isolated");
  const installSnap = await placed.installation?.({ env: SECRET_ENV });
  const redeemErr: unknown = await placed.redeemLimitReset?.(bundled, { idempotencyKey: "k1", env: SECRET_ENV }).catch((error: unknown) => error);
  const inspectRes = await placed.inspectLimitResets?.(bundled, { env: SECRET_ENV });
  const logoutRes = await placed.logout?.(bundled, { env: SECRET_ENV });
  const loginRes = await placed.login?.(bundled, {
    onEvent: (event) => { seenEvents.push(event); },
    prompt: async (prompt) => { await Promise.resolve(); seenPrompts.push(prompt); return "code"; },
  }, { env: SECRET_ENV });
  const sideRes = await placed.sideQuestion?.(bundled, { sessionId: "00000000-0000-4000-8000-000000000001", cwd: "/w", question: "q", env: SECRET_ENV });

  expect(seenPrompts).toHaveLength(1);
  expect(seenPrompts[0]?.signal).toBe(promptSignal);
  const dumped = `${JSON.stringify([installSnap, inspectRes, logoutRes, loginRes, sideRes, seenEvents, seenPrompts])}\n${inspect(redeemErr, { depth: null })}`;
  for (const secret of ALL_SECRETS) {
    expect(dumped).not.toContain(secret);
  }
  expect(dumped).toContain("[redacted]");
});

test("codexRuntime installation timeout and logout redact options.env secrets from stderr and detail", async () => {
  const { command: hangingCommand } = await writeScriptBinary(
    "codex-hang",
    [
      "const args = process.argv.slice(2);",
      "if (args[0] === 'app-server') {",
      String.raw`  process.stderr.write("fatal key=" + (process.env.OPENAI_API_KEY ?? "") + " proxy=" + (process.env.HTTPS_PROXY ?? "") + "\n");`,
      "  setTimeout(() => {}, 10_000);",
      "}",
    ].join("\n"),
  );
  const { command: logoutCommand } = await writeScriptBinary(
    "codex-logout",
    [
      "const args = process.argv.slice(2);",
      "if (args[0] === 'logout') {",
      String.raw`  process.stderr.write("Error logging out: proxy " + (process.env.HTTPS_PROXY ?? "") + "\n");`,
      "  process.exit(1);",
      "}",
      String.raw`process.stderr.write("Logged in using ChatGPT\n");`,
      "process.exit(0);",
    ].join("\n"),
  );
  const apiKey = "sk-install-timeout-canary-12345678";
  const proxyPass = "proxy-secret-canary-87654321";
  const proxyUrl = `https://u:${proxyPass}@127.0.0.1:1`;

  // The fixture must write its stderr before this deadline, also on a loaded machine.
  const caught: unknown = await codexRuntime.installation({
    timeoutMs: 2000,
    env: { OAR_CODEX_BIN: hangingCommand, OPENAI_API_KEY: apiKey, HTTPS_PROXY: proxyUrl },
  }).catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(Error);
  const errorDump = inspect(caught, { depth: null });
  expect(errorDump).not.toContain(apiKey);
  expect(errorDump).not.toContain(proxyPass);
  expect(errorDump).toContain("[redacted]");

  const logoutRes = await codexRuntime.logout(
    { kind: "available", via: "executable", command: logoutCommand, version: "codex-cli 0.174.0" },
    { env: { OPENAI_API_KEY: apiKey, HTTPS_PROXY: proxyUrl } },
  );
  expect(logoutRes.kind).toBe("failed");
  expect(JSON.stringify(logoutRes)).not.toContain(proxyPass);
  expect(JSON.stringify(logoutRes)).toContain("[redacted]");
});

test("contract guard: redactRuntimeReaders wraps every non-session Runtime method whose options accept env", () => {
  const contractFile = path.resolve("packages/oar/src/contracts/runtime.ts");
  const runtimeHelperFile = path.resolve("packages/oar/src/shared/runtime.ts");
  const program = ts.createProgram([contractFile], {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(contractFile);
  expect(source).toBeDefined();
  if (source === undefined) { return; }

  const runtimeDecl = source.statements.find(
    (stmt): stmt is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(stmt) && stmt.name.text === "Runtime",
  );
  expect(runtimeDecl).toBeDefined();
  if (runtimeDecl === undefined) { return; }

  const runtimeType = checker.getTypeAtLocation(runtimeDecl);
  const envAcceptingMethods: string[] = [];
  for (const prop of runtimeType.getProperties()) {
    if (prop.name !== "session") {
      const propType = checker.getTypeOfSymbolAtLocation(prop, runtimeDecl);
      const nonNullable = checker.getNonNullableType(propType);
      const acceptsEnv = nonNullable.getCallSignatures().some((sig) =>
        sig.getParameters().some((param) => {
          const paramType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(param, runtimeDecl));
          return paramType.getProperty("env") !== undefined;
        }),
      );
      if (acceptsEnv) { envAcceptingMethods.push(prop.name); }
    }
  }
  expect(envAcceptingMethods.length).toBeGreaterThanOrEqual(14);

  const helperSource = readFileSync(runtimeHelperFile, "utf8");
  const helperAst = ts.createSourceFile(runtimeHelperFile, helperSource, ts.ScriptTarget.ESNext, true);
  const redactFn = helperAst.statements.find(
    (stmt): stmt is ts.FunctionDeclaration => ts.isFunctionDeclaration(stmt) && stmt.name?.text === "redactRuntimeReaders",
  );
  expect(redactFn).toBeDefined();
  const bodyText = redactFn === undefined ? "" : helperSource.slice(redactFn.pos, redactFn.end);
  const missing = envAcceptingMethods.filter((name) => !new RegExp(String.raw`\bruntime\.${name}\b`, "u").test(bodyText));
  expect(missing).toEqual([]);
});
