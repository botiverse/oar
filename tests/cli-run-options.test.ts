import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readRunInputs } from "../packages/cli/src/run-options.js";

function tempFile(onTestFinished: (cleanup: () => void) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "oar-input-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  return join(dir, "input");
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "packages/cli/src/index.ts", ...args], { encoding: "utf8" });
}

test("run passes supplied session options and preserves UTF-8 prompt text", ({ onTestFinished }) => {
  const file = tempFile(onTestFinished);
  const config = `${file}.json`;
  const servers = [{ name: "local", command: "cmd", args: ["a"], env: { KEY: "value" } },
    { name: "web", type: "http", url: "https://example.test", origin: "serveMcpTools", headers: { key: "value" } }];
  writeFileSync(file, " 指令\r\n");
  for (const shape of [servers, { mcpServers: servers }]) {
    writeFileSync(config, JSON.stringify(shape));
    expect(readRunInputs({ mcpConfig: config, systemPrompt: "", appendSystemPromptFile: file }))
      .toEqual({ mcpServers: servers, systemPrompt: "", appendSystemPrompt: " 指令\r\n" });
  }
});

test("empty file and inline prompts remain present", ({ onTestFinished }) => {
  const file = tempFile(onTestFinished);
  writeFileSync(file, "");
  expect(readRunInputs({ systemPromptFile: file, appendSystemPrompt: "" })).toEqual({ systemPrompt: "", appendSystemPrompt: "" });
  expect(readRunInputs({})).toEqual({});
});

test.each(["--system-prompt", "--append-system-prompt"])("%s conflicts with its file", (flag) => {
  const result = cli("run", "pi", "hi", flag, "", `${flag}-file`, "missing");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("cannot be used with");
});

test("bad input fails before opening and keeps JSON values out of diagnostics", ({ onTestFinished }) => {
  const file = tempFile(onTestFinished);
  const missing = cli("run", "pi", "hi", "--system-prompt-file", file);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain(file);
  writeFileSync(file, '{"secret":SENTINEL_TOKEN}');
  const invalid = cli("run", "pi", "hi", "--mcp-config", file);
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain("invalid JSON");
  expect(invalid.stderr + invalid.stdout).not.toContain("SENTINEL_TOKEN");
});

test.for([
  { enabled: false },
  { url: "http://127.0.0.1", headers: { key: "value" } },
  { type: "http", url: "http://127.0.0.1" },
])("run rejects unsupported MCP fields %j before server startup", (extra, { onTestFinished }) => {
  const file = tempFile(onTestFinished);
  const marker = `${file}.started`;
  const args = ["-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker];
  writeFileSync(file, JSON.stringify([{ name: "SENTINEL_NAME", command: process.execPath, args, ...extra }]));
  const result = cli("run", "pi", "hi", "--mcp-config", file);
  expect(existsSync(marker)).toBe(false);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--mcp-config: unsupported field");
  expect(result.stderr + result.stdout).not.toContain("SENTINEL_NAME");
});

test("config validates transport fields and refuses server maps", ({ onTestFinished }) => {
  const file = tempFile(onTestFinished);
  for (const shape of [{ mcpServers: { server: {} } }, [{ name: "s", command: "cmd", env: { key: 1 } }],
    [{ name: "s", type: "http", url: "u", origin: "wrong" }]]) {
    writeFileSync(file, JSON.stringify(shape));
    expect(() => readRunInputs({ mcpConfig: file })).toThrow("expected an array");
  }
});

test("installation JSON includes capabilities for the bundled Pi runtime", () => {
  const result = cli("installation", "pi", "--json");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject([{ runtimeId: "pi", installation: { kind: "available" }, capabilities: { mcpTransports: ["stdio", "http"] } }]);
});
