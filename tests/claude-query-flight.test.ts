/* oxlint-disable eslint/max-statements, typescript/promise-function-async -- Each case keeps its fake process, spawn evidence and assertions together; the reader table lists promise-returning queries. */
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { claudeAccountUsage } from "../packages/oar/src/runtimes/claude/account-usage.js";
import { claudeAuthStatus } from "../packages/oar/src/runtimes/claude/auth-status.js";
import { claudeCommands, claudeMcpServers, claudeSkills, claudeTools } from "../packages/oar/src/runtimes/claude/inventory.js";
import { claudeListModels } from "../packages/oar/src/runtimes/claude/list-models.js";

const FAKE_CLAUDE_SCRIPT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--help")) {
  process.stdout.write("--safe-mode\\n");
  process.exit(0);
}
if (process.env.OAR_SPAWN_LOG) { appendFileSync(process.env.OAR_SPAWN_LOG, "spawn\\n"); }
if (process.argv.includes("auth")) {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "probe@example.invalid", subscriptionType: "max" }) + "\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const request = JSON.parse(line);
  const subtype = request?.request?.subtype;
  let response = {};
  if (subtype === "list_models") response = { models: [{ value: "sonnet", resolvedModel: "claude-sonnet-5" }] };
  else if (subtype === "initialize") response = { account: { email: "probe@example.invalid" }, commands: [] };
  else if (subtype === "get_usage") response = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: "2026-11-20T10:00:00Z" } } };
  else if (subtype === "get_context_usage") response = { skills: { skillFrontmatter: [] }, includedSkills: 0, totalSkills: 0 };
  else if (subtype === "mcp_status") response = { mcpServers: [] };
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: request.request_id, response } }) + "\\n");
  }, 80);
});
rl.on("close", () => { setTimeout(() => process.exit(0), 10); });
`;

async function createFakeClaude(): Promise<{ readonly command: string; readonly dir: string; readonly log: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-claude-flight-"));
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const script = path.join(dir, "fake-claude.mjs");
  const log = path.join(dir, "spawns.log");
  await writeFile(script, process.platform === "win32" ? FAKE_CLAUDE_SCRIPT : `#!${process.execPath}\n${FAKE_CLAUDE_SCRIPT}`);
  const command = process.platform === "win32" ? path.join(dir, "fake-claude.cmd") : script;
  await (process.platform === "win32" ? writeFile(command, `@"${process.execPath}" "${script}" %*\r\n`) : chmod(script, 0o755));
  return { command, dir, log };
}

async function spawnCount(log: string): Promise<number> {
  const content = await readFile(log, "utf8").catch(() => "");
  return content.split("\n").filter((line) => line.length > 0).length;
}

const envFor = (fake: { readonly dir: string; readonly log: string }) => ({
  OAR_SPAWN_LOG: fake.log, CLAUDE_CONFIG_DIR: fake.dir, HOME: fake.dir,
});

test("concurrent identical Claude model listings share one process, and a later call queries again", async () => {
  const fake = await createFakeClaude();
  const installation = { kind: "available", via: "executable", command: fake.command, version: "2.1.328" } as const;
  const options = { env: envFor(fake) };
  const [first, second] = await Promise.all([claudeListModels(installation, options), claudeListModels(installation, options)]);
  expect(first).toEqual(second);
  expect(first.kind).toBe("ok");
  expect(await spawnCount(fake.log)).toBe(1);
  await claudeListModels(installation, options);
  expect(await spawnCount(fake.log)).toBe(2);
});

test("concurrent identical account usage, inventory and auth status reads each share one process", async () => {
  for (const read of [
    (installation: Parameters<typeof claudeAccountUsage>[0], options: object) => claudeAccountUsage(installation, options),
    (installation: Parameters<typeof claudeSkills>[0], options: object) => claudeSkills(installation, options),
    (installation: Parameters<typeof claudeCommands>[0], options: object) => claudeCommands(installation, options),
    (installation: Parameters<typeof claudeMcpServers>[0], options: object) => claudeMcpServers(installation, options),
    (installation: Parameters<typeof claudeTools>[0], options: object) => claudeTools(installation, options),
    (installation: Parameters<typeof claudeAuthStatus>[0], options: object) => claudeAuthStatus(installation, options),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Each case creates its own fake executable and log.
    const fake = await createFakeClaude();
    const installation = { kind: "available", via: "executable", command: fake.command, version: "2.1.328" } as const;
    const options = { env: envFor(fake) };
    // oxlint-disable-next-line no-await-in-loop -- Each case owns a fresh fake executable and spawn log.
    const [first, second] = await Promise.all([read(installation, options), read(installation, options)]);
    expect(first).toEqual(second);
    // oxlint-disable-next-line no-await-in-loop -- Assert the spawn log before the next case creates its own.
    expect(await spawnCount(fake.log)).toBe(1);
  }
});

test("concurrent reads with different environments are not coalesced", async () => {
  const fake = await createFakeClaude();
  const installation = { kind: "available", via: "executable", command: fake.command, version: "2.1.328" } as const;
  const firstLog = path.join(fake.dir, "first.log");
  const secondLog = path.join(fake.dir, "second.log");
  await Promise.all([
    claudeListModels(installation, { env: { OAR_SPAWN_LOG: firstLog, CLAUDE_CONFIG_DIR: fake.dir, HOME: fake.dir } }),
    claudeListModels(installation, { env: { OAR_SPAWN_LOG: secondLog, CLAUDE_CONFIG_DIR: fake.dir, HOME: fake.dir } }),
  ]);
  expect(await spawnCount(firstLog)).toBe(1);
  expect(await spawnCount(secondLog)).toBe(1);
});
