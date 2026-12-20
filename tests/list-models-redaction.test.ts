/* oxlint-disable eslint/max-statements -- Each test sets up one fake executable or runtime fixture and verifies redaction invariants. */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { createBubRuntime, createCybionRuntime, createDimRuntime, createFxRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createOiRuntime, createOmpRuntime, createVibeRuntime } from "../packages/oar/src/community/index.js";
import { bottegaRuntime, createCursorRuntime, opencodeRuntime, qwenRuntime, RuntimeFailureError, type CursorSdk } from "../packages/oar/src/index.js";
import { defineRedactedRuntime, redactEnvQuery } from "../packages/oar/src/shared/runtime.js";

const tempDirs: string[] = [];
const bundled = { kind: "available", via: "bundled" } as const;
const failingStderrScript = String.raw`process.stderr.write("fatal key=" + (process.env.OPENROUTER_API_KEY ?? "") + "\n"); process.exit(1);`;
const unusedAsync = async (): Promise<never> => { await Promise.resolve(); throw new Error("unused"); };

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(async (dir) => { await rm(dir, { recursive: true, force: true }); }));
});

async function writeScriptBinary(name: string, body: string): Promise<{ readonly dir: string; readonly command: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), `oar-${name}-lm-`));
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

test("bottega listModels rejects invalid timeoutMs with RangeError and redacts options.env secrets from stderr", async () => {
  const { dir, command } = await writeScriptBinary("bottega", failingStderrScript);
  const installation = { kind: "available", via: "executable", command } as const;
  await expect(bottegaRuntime.listModels(installation, { cwd: dir, timeoutMs: -1 })).rejects.toBeInstanceOf(RangeError);
  await expect(bottegaRuntime.listModels(installation, { cwd: dir, timeoutMs: Number.NaN })).rejects.toBeInstanceOf(RangeError);

  const canary = "sk-secret-bottega-list-models-987654321";
  const failed = await bottegaRuntime.listModels(installation, { cwd: dir, env: { OPENROUTER_API_KEY: canary } });
  expect(failed.kind).toBe("unsupported");
  expect(JSON.stringify(failed)).not.toContain(canary);
  expect(JSON.stringify(failed)).toContain("[redacted]");
});

test("bottega listModels redacts BOTTEGA_KEY_<ID>, OPENROUTER_API_KEY and other env secrets in ok model fields", async () => {
  const { dir, command } = await writeScriptBinary(
    "bottega",
    [
      "const payload = { models: [",
      "  { provider: 'openrouter', id: 'm-' + (process.env.BOTTEGA_KEY_OPENROUTER ?? ''), name: 'Name ' + (process.env.OPENROUTER_API_KEY ?? ''), providerName: 'Prov ' + (process.env.BOTTEGA_KEY_OPENROUTER ?? '') },",
      "  { provider: 'bedrock', id: 'b-' + (process.env.AWS_BEARER_TOKEN_BEDROCK ?? ''), name: 'Hdr ' + (process.env.ANTHROPIC_CUSTOM_HEADERS ?? ''), providerName: 'Proxy ' + (process.env.HTTPS_PROXY ?? '') },",
      "] };",
      String.raw`process.stdout.write(JSON.stringify(payload) + "\n");`,
    ].join("\n"),
  );
  const bottegaKey = "sk-bottega-key-canary-12345678";
  const openrouterKey = "sk-openrouter-canary-87654321";
  const bedrockToken = "bedrock-bearer-canary-11223344";
  const customBearer = "sk-custom-header-canary-55667788";
  const proxyPass = "proxy-secret-canary-99887766";
  const proxyUrl = `https://user:${proxyPass}@proxy.example.test:8443`;
  const result = await bottegaRuntime.listModels(
    { kind: "available", via: "executable", command },
    {
      cwd: dir,
      env: {
        BOTTEGA_KEY_OPENROUTER: bottegaKey,
        OPENROUTER_API_KEY: openrouterKey,
        AWS_BEARER_TOKEN_BEDROCK: bedrockToken,
        ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${customBearer}`,
        HTTPS_PROXY: proxyUrl,
      },
    },
  );
  expect(result).toEqual({
    kind: "ok",
    models: [
      { id: "openrouter/m-[redacted]", displayName: "Name [redacted]", provider: { id: "openrouter", displayName: "Prov [redacted]" } },
      { id: "bedrock/b-[redacted]", displayName: "Hdr [redacted]", provider: { id: "bedrock", displayName: "Proxy [redacted]" } },
    ],
  });
  const serialized = JSON.stringify(result);
  for (const secret of [bottegaKey, openrouterKey, bedrockToken, customBearer, proxyPass, proxyUrl]) {
    expect(serialized).not.toContain(secret);
  }
});

test("opencode v1 listModels redacts options.env secrets from ok models and thrown processFailure message and cause", async () => {
  const { dir: okDir, command: okCommand } = await writeScriptBinary(
    "opencode-ok",
    [
      "const k = process.env.OPENROUTER_API_KEY ?? '';",
      "const b = process.env.BOTTEGA_KEY_CUSTOM ?? '';",
      String.raw`process.stdout.write("openrouter/m-" + k + "\n{\n  \"name\": \"Model " + b + "\",\n  \"providerID\": \"prov-" + k + "\"\n}\n");`,
    ].join("\n"),
  );
  const key = "sk-opencode-ok-canary-12345678";
  const bottegaKey = "sk-opencode-bottega-canary-87654321";
  const ok = await opencodeRuntime.listModels(
    { kind: "available", via: "executable", command: okCommand, version: "1.18.30" },
    { cwd: okDir, timeoutMs: 5000, env: { OPENROUTER_API_KEY: key, BOTTEGA_KEY_CUSTOM: bottegaKey } },
  );
  expect(ok).toEqual({
    kind: "ok",
    models: [{ id: "openrouter/m-[redacted]", displayName: "Model [redacted]", provider: { id: "prov-[redacted]" } }],
  });

  const { dir, command } = await writeScriptBinary("opencode", failingStderrScript);
  const canary = "sk-secret-opencode-list-models-987654321";
  const caught: unknown = await opencodeRuntime.listModels(
    { kind: "available", via: "executable", command, version: "1.18.30" },
    { cwd: dir, timeoutMs: 5000, env: { OPENROUTER_API_KEY: canary } },
  ).catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(Error);
  const message = caught instanceof Error ? caught.message : String(caught);
  const cause = caught instanceof Error ? JSON.stringify(caught.cause ?? null) : "";
  expect(message).not.toContain(canary);
  expect(cause).not.toContain(canary);
  expect(message).toContain("[redacted]");
  expect(cause).toContain("[redacted]");
});

test("cursor listModels redacts inherited CURSOR_API_KEY in ok model output", async () => {
  const inheritedKey = "sk-cursor-inherited-canary-12345678";
  vi.stubEnv("CURSOR_API_KEY", inheritedKey);
  const fakeSdk: CursorSdk = {
    Agent: { create: unusedAsync, resume: unusedAsync, listRuns: unusedAsync },
    Cursor: {
      models: {
        list: async () => {
          await Promise.resolve();
          return [{ id: `model-${inheritedKey}`, displayName: `Display ${inheritedKey}`, variants: [] }];
        },
      },
    },
  };
  const cursor = createCursorRuntime({ sdk: async () => { await Promise.resolve(); return fakeSdk; } });
  const result = await cursor.listModels(bundled);
  expect(result).toEqual({ kind: "ok", models: [{ id: "model-[redacted]", displayName: "Display [redacted]" }] });
});

function secretFixture(): {
  readonly bottegaSecret: string;
  readonly bedrockSecret: string;
  readonly headerBearer: string;
  readonly proxyPass: string;
  readonly proxyUrl: string;
  readonly env: Readonly<Record<string, string>>;
  readonly allSecrets: readonly string[];
} {
  const bottegaSecret = "sk-bottega-shared-canary-12345678";
  const bedrockSecret = "bedrock-shared-canary-87654321";
  const headerBearer = "sk-header-shared-canary-11223344";
  const proxyPass = "proxy-shared-canary-55667788";
  const proxyUrl = `http://user:${proxyPass}@proxy.local:8080`;
  return {
    bottegaSecret, bedrockSecret, headerBearer, proxyPass, proxyUrl,
    env: {
      BOTTEGA_KEY_TEST: bottegaSecret,
      AWS_BEARER_TOKEN_BEDROCK: bedrockSecret,
      ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${headerBearer}\nX-Extra: ${bottegaSecret}`,
      HTTP_PROXY: proxyUrl,
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    },
    allSecrets: [bottegaSecret, bedrockSecret, headerBearer, proxyPass, proxyUrl],
  };
}

test("defineRedactedRuntime redacts listModels ok, unauthenticated, unsupported, thrown errors, and preserves withPlacement", async () => {
  const { bottegaSecret, bedrockSecret, headerBearer, proxyUrl, env } = secretFixture();
  let mode: "ok" | "unauthenticated" | "unsupported" | "throw" = "ok";
  const runtime = defineRedactedRuntime({
    id: "synthetic-list-models",
    session: async () => { await Promise.resolve(); throw new Error("unused"); },
    listModels: async () => {
      await Promise.resolve();
      if (mode === "unauthenticated") { return { kind: "unauthenticated", detail: `auth failed ${bottegaSecret} ${bedrockSecret}` }; }
      if (mode === "unsupported") { return { kind: "unsupported", reason: `unsupported ${headerBearer} ${proxyUrl}` }; }
      if (mode === "throw") { throw new RuntimeFailureError("auth", `boom ${bottegaSecret}`, { cause: { token: bedrockSecret, proxy: proxyUrl } }); }
      return { kind: "ok", models: [{ id: `m/${bottegaSecret}`, displayName: `${bedrockSecret} AKIAIOSFODNN7EXAMPLE`, provider: { id: "p", displayName: `${headerBearer} ${proxyUrl}` } }] };
    },
  });

  const placed = runtime.withPlacement("isolated");
  expect(await placed.listModels?.(bundled, { env })).toEqual({
    kind: "ok",
    models: [{ id: "m/[redacted]", displayName: "[redacted] AKIAIOSFODNN7EXAMPLE", provider: { id: "p", displayName: "[redacted] [redacted]" } }],
  });
  mode = "unauthenticated";
  expect(await placed.listModels?.(bundled, { env })).toEqual({ kind: "unauthenticated", detail: "auth failed [redacted] [redacted]" });
  mode = "unsupported";
  expect(await placed.listModels?.(bundled, { env })).toEqual({ kind: "unsupported", reason: "unsupported [redacted] [redacted]" });
  mode = "throw";
  const thrown: unknown = await placed.listModels?.(bundled, { env }).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(RuntimeFailureError);
  expect(thrown).toMatchObject({ failure: "auth", reason: "boom [redacted]", cause: { token: "[redacted]", proxy: "[redacted]" } });
  expect(inspect(thrown, { depth: null })).not.toContain(bottegaSecret);

  const untouched = { kind: "ok" as const, models: [{ id: "plain/model" }] };
  const passthrough = redactEnvQuery(async () => { await Promise.resolve(); return untouched; });
  expect(await passthrough(bundled, { env })).toBe(untouched);
});

test("defineRedactedRuntime redacts skills, commands, mcpServers, tools, accountUsage, authStatus, and providers while preserving localOnly", async () => {
  const { bottegaSecret, bedrockSecret, headerBearer, proxyPass, proxyUrl, env, allSecrets } = secretFixture();
  const authStatus = Object.assign(async () => {
    await Promise.resolve();
    return { kind: "logged_in" as const, source: `src:${bottegaSecret}`, account: { email: `${headerBearer}@example.test`, plan: proxyUrl } };
  }, { localOnly: true as const });
  const runtime = defineRedactedRuntime({
    id: "synthetic-readers",
    session: async () => { await Promise.resolve(); throw new Error("unused"); },
    skills: async () => { await Promise.resolve(); return { kind: "ok", scope: { kind: "workspace", cwd: "/w" }, observedAt: "2026-11-30T00:00:00.000Z", view: "discovered", partial: false, items: [{ name: `skill-${bottegaSecret}`, description: bedrockSecret }] }; },
    commands: async () => { await Promise.resolve(); return { kind: "ok", scope: { kind: "workspace", cwd: "/w" }, observedAt: "2026-11-30T00:00:00.000Z", view: "discovered", partial: false, items: [{ name: `cmd-${headerBearer}` }] }; },
    mcpServers: async () => { await Promise.resolve(); return { kind: "ok", scope: { kind: "workspace", cwd: "/w" }, observedAt: "2026-11-30T00:00:00.000Z", view: "discovered", partial: false, items: [{ id: "m1", name: "srv", error: `failed via ${proxyUrl}` }] }; },
    tools: async () => { await Promise.resolve(); return { kind: "ok", scope: { kind: "workspace", cwd: "/w" }, observedAt: "2026-11-30T00:00:00.000Z", view: "registered", partial: false, items: [{ name: "t1", description: `uses ${bedrockSecret}` }] }; },
    accountUsage: async () => { await Promise.resolve(); return { kind: "available", plan: `plan-${bottegaSecret}`, email: `${headerBearer}@example.test`, rateLimited: false, windows: [{ label: `win-${proxyPass}`, usedRatio: 0.5 }] }; },
    authStatus,
    providers: async () => { await Promise.resolve(); return [{ providerId: `prov-${bottegaSecret}`, configured: true, label: bedrockSecret }]; },
  });

  expect(runtime.authStatus.localOnly).toBe(true);
  const placed = runtime.withPlacement("isolated");
  expect(placed.authStatus?.localOnly).toBe(true);
  const results = await Promise.all([
    placed.skills(bundled, { env }),
    placed.commands(bundled, { env }),
    placed.mcpServers(bundled, { env }),
    placed.tools(bundled, { env }),
    placed.accountUsage?.(bundled, { env }),
    placed.authStatus?.(bundled, { env }),
    placed.providers?.(bundled, { resolve: false, env }),
  ]);
  const dumped = JSON.stringify(results);
  for (const secret of allSecrets) {
    expect(dumped).not.toContain(secret);
  }
  expect(dumped).toContain("[redacted]");
});

function importedSpecifiers(file: string): readonly string[] {
  const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
  return importedFiles.map((ref) => ref.fileName);
}

test("cross-runtime invariant: every built-in and community runtime uses defineRedactedRuntime and contracts imports no shared modules", () => {
  const contractsDir = path.resolve("packages/oar/src/contracts");
  const contractFiles = readdirSync(contractsDir, { recursive: true, encoding: "utf8" }).filter((name) => /\.[cm]?[jt]sx?$/u.test(name));
  const sharedViolations = contractFiles.flatMap((name) =>
    importedSpecifiers(path.join(contractsDir, name))
      .filter((specifier) => specifier.startsWith("../shared/") || specifier === "../shared")
      .map((specifier) => `${name} imports ${specifier}`),
  );
  expect(sharedViolations).toEqual([]);

  const roots = [path.resolve("packages/oar/src/runtimes"), path.resolve("packages/oar/src/community")];
  const entries = roots.flatMap((root) =>
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name, "index.ts")),
  );
  expect(entries.length).toBeGreaterThanOrEqual(19);
  const missingRedactedWrapper: string[] = [];
  for (const file of entries) {
    const source = readFileSync(file, "utf8");
    const imports = importedSpecifiers(file);
    if (!imports.includes("../../shared/runtime.js") || !/\bdefineRedactedRuntime\s*\(/u.test(source) || /\bdefineRuntime\s*\(/u.test(source)) {
      missingRedactedWrapper.push(path.relative(process.cwd(), file));
    }
  }
  expect(missingRedactedWrapper).toEqual([]);

  expect(qwenRuntime.authStatus.localOnly).toBe(true);
  expect(createCursorRuntime({ execution: "subprocess", sdkModule: "@cursor/sdk" }).authStatus.localOnly).toBe(true);
  expect(createMorphRuntime().id).toBe("morph");
  expect(createCybionRuntime({ baseUrl: "http://127.0.0.1:1", apiKey: "cyb_test_placeholder" }).id).toBe("cybion");
  expect(createDimRuntime().id).toBe("dim");
  expect(createBubRuntime().id).toBe("bub");
  expect(createMiniMaxCodeRuntime().id).toBe("minimax-code");
  expect(createFxRuntime().id).toBe("fx");
  expect(createVibeRuntime().id).toBe("vibe");
  expect(createOiRuntime().id).toBe("oi");
  expect(createOmpRuntime().id).toBe("omp");
});
