/**
 * OAR_DSH_BIN=/absolute/path/to/dsh pnpm tsx experiments/runtime-version-checks/dsh-resume-roles.ts
 * Compare the native system log with message roles seen by a loopback Chat
 * Completions provider. Only synthetic markers and role names leave the fixture.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { asRecord, asRecordList, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { say, untilCount, withDshFixture } from "../../sea-trial/vendor/support/dsh-fixture.js";
import { durableEvents } from "../../sea-trial/vendor/support/dsh-provider.js";

const command = process.env.OAR_DSH_BIN;
assert.ok(command !== undefined && isAbsolute(command), "Set OAR_DSH_BIN to the absolute DSH executable path");
const first = "OAR_FIRST_001";
const replacement = "OAR_SECOND_002";
const markers = (value: unknown): readonly string[] => [first, replacement].filter(marker => JSON.stringify(value ?? null).includes(marker));

async function queueOnCreation(cwd: string, home: string): Promise<void> {
  const plugin = join(cwd, "queue-on-created.mjs");
  await writeFile(plugin, `export function apply(ctx) {
    ctx.on("agent/created", ({ agent }) => {
      agent.followup({ id: crypto.randomUUID(), role: "user", content: [{ type: "text", text: "AUTO_INPUT" }], source: { kind: "user" } });
    });
  }`);
  const patch = join(home, "cordis.patch.yml");
  const rows: unknown = JSON.parse(await readFile(patch, "utf8"));
  assert.ok(Array.isArray(rows));
  await writeFile(patch, JSON.stringify([...asRecordList(rows), { insert: [{ id: "queue-on-created", name: pathToFileURL(plugin).href }] }]));
}

function roles(messages: readonly JsonRecord[]): readonly { index: number; role: unknown; marker: string }[] {
  return messages.flatMap(({ role, content }, index) => markers(content).map(marker => ({ index, role, marker })));
}

async function observe(mode: "ordinary" | "hook" | "hookWait"): Promise<void> {
  await withDshFixture(() => say("ok"), async ({ open, aimock, provider, installation }) => {
    assert.ok(installation.via === "executable" && installation.command === command);
    if (mode !== "ordinary") { await queueOnCreation(aimock.cwd, aimock.home); }
    const turn = async (systemPrompt: string, resume?: string): Promise<string> => {
      const session = await open({ systemPrompt, ...(resume === undefined ? {} : { resume }) });
      try {
        if (resume !== undefined) { assert.equal(session.id, resume); }
        if (mode === "ordinary") {
          const started = await session.prompt("hi");
          assert.deepEqual(await awaitTurnEnd(session, started.seq), { kind: "completed" });
        } else {
          await untilCount(() => provider.requests.length, resume === undefined ? 1 : 2);
          if (mode === "hookWait") { await delay(1500); }
        }
        return session.id;
      } finally { await session.dispose(); }
    };
    const id = await turn(first);
    assert.equal(provider.requests.length, 1);
    await turn(replacement, id);
    assert.equal(provider.requests.length, 2);
    const [original, resumed] = provider.requests;
    assert.ok(original && resumed);
    const log = await durableEvents(aimock.home, id);
    const nativeSystem = log.filter(event => event.type === "system/message")
      .map(event => markers(asRecord(asRecord(event.data)?.message)?.content));
    console.log(JSON.stringify({ version: installation.version, mode, nativeSystem, original: roles(original.messages), resumed: roles(resumed.messages) }));
  });
}

await observe("ordinary");
await observe("hook");
await observe("hookWait");
