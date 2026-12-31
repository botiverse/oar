import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { expect, test } from "vitest";
import { serveMcpTools as rootServeMcpTools } from "../packages/oar/src/index.js";
import {
  serveMcpTools,
  type HostTool,
  type HostToolContent,
  type HostToolResult,
  type ServeMcpToolsOptions,
  type ServedMcpTools,
} from "../packages/oar/src/mcp/index.js";

test("the mcp entry bundles with only Node built-ins and no runtime adapters or SDK modules", async () => {
  const result = await build({
    entryPoints: ["packages/oar/src/mcp/index.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
  });
  const nonNodeImports = Object.values(result.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((entry) => !entry.path.startsWith("node:"));
  expect(nonNodeImports).toEqual([]);
  const outside = Object.keys(result.metafile.inputs).filter((file) =>
    !file.startsWith("packages/oar/src/mcp/")
    && !file.startsWith("packages/oar/src/shared/")
    && !file.startsWith("packages/oar/src/contracts/"),
  );
  expect(outside).toEqual([]);
});

const SIDE_EFFECT_PROBE = String.raw`
import assert from "node:assert/strict";
const before = new Set(Object.getOwnPropertyNames(globalThis));
const resources = process.getActiveResourcesInfo().length;
const mod = await import(process.argv[1]);
assert.deepEqual(Object.keys(mod), ["experimentalMcpElicitationServer", "serveMcpTools"]);
assert.equal(typeof mod.serveMcpTools, "function");
const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));
if (added.length > 0) { console.error("global written: " + added.join(",")); process.exit(3); }
if (process.getActiveResourcesInfo().length > resources) { console.error("left running: " + process.getActiveResourcesInfo().join(",")); process.exit(4); }
`;

async function probeBundle(banner: string): Promise<number> {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-mcp-probe-"));
  try {
    const result = await build({
      entryPoints: ["packages/oar/src/mcp/index.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      banner: { js: banner },
    });
    const file = path.join(dir, "mcp.mjs");
    writeFileSync(file, result.outputFiles[0]?.text ?? "");
    execFileSync(process.execPath, ["--input-type=module", "-e", SIDE_EFFECT_PROBE, pathToFileURL(file).href], { stdio: "pipe" });
    return 0;
  } catch (error) {
    const status: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
    return typeof status === "number" ? status : -1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("importing the mcp entry writes no global and leaves nothing running", async () => {
  expect(await probeBundle("")).toBe(0);
  expect(await probeBundle("globalThis.__mcpSideEffect = 1;")).toBe(3);
  expect(await probeBundle("setInterval(() => {}, 60_000);")).toBe(4);
});

test("package.json exposes ./mcp pointing to dist/mcp/index", () => {
  const manifest: unknown = JSON.parse(readFileSync("packages/oar/package.json", "utf8"));
  const exportsField: unknown = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "exports") : undefined;
  expect(typeof exportsField === "object" && exportsField !== null ? Reflect.get(exportsField, "./mcp") : undefined).toEqual({
    types: "./dist/mcp/index.d.ts",
    import: "./dist/mcp/index.js",
  });
  expect(serveMcpTools).toBe(rootServeMcpTools);
});

test("serveMcpTools from the mcp entry serves host tools end to end", async () => {
  const content: HostToolContent = { type: "text", text: "pong" };
  const result: HostToolResult = { content: [content] };
  const tool: HostTool = { name: "ping", inputSchema: { type: "object" }, handler: () => result };
  const options: ServeMcpToolsOptions = { name: "host", tools: [tool] };
  const served: ServedMcpTools = await serveMcpTools(options);
  try {
    expect(served.server).toMatchObject({ name: "host", type: "http", origin: "serveMcpTools" });
  } finally {
    await served.close();
  }
});
