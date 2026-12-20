/** Exercise unified Grok's Shell wake in a temporary home with a local provider. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { grokRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { asRecord } from "../../packages/oar/src/shared/json.js";
import { startGrokAimock } from "../../sea-trial/harness/aimock-acp.js";

const provider = await startGrokAimock((mock) => {
  mock.on({ predicate: (request) => {
    const last = request.messages.at(-1);
    return last?.role === "user" && JSON.stringify(last.content).includes("START_WORK") && (request.tools?.length ?? 0) > 0;
  } }, { toolCalls: [{ id: "bg-bash-call", name: "Shell", arguments: JSON.stringify({
    command: "sleep 3; echo done", description: "background shell probe", block_until_ms: 0,
  }) }] });
  mock.on({ predicate: () => true }, { content: "ack" });
});

async function waitForWake(session: Session): Promise<void> {
  const deadline = Date.now() + 30_000;
  let runningId: string | undefined = undefined;
  let matched = false;
  let cursor = 0;
  while (Date.now() < deadline) {
    const records = session.records();
    for (const record of records.slice(cursor).filter((entry) => entry.kind === "frame")) {
      const params = asRecord(record.body.native);
      const update = asRecord(params?.update);
      if (record.body.type === "_x.ai/queue/changed") {
        const id = params?.runningPromptId;
        if (typeof id === "string" && id.startsWith("remote-turn-")) { runningId = id; }
        if (matched && id === undefined) { return; }
      }
      if (runningId !== undefined && update?.sessionUpdate === "turn_completed") {
        assert.ok(update.prompt_id === `task-completed-bg-bash-call#${runningId.slice("remote-turn-".length)}`, "Mismatched wake id");
        matched = true;
      }
    }
    cursor = records.length;
    // oxlint-disable-next-line no-await-in-loop -- Wait for the native wake and its trailing queue snapshot.
    await delay(100);
  }
  throw new Error("Did not observe a remote shell wake, its matching completion and the idle queue");
}

const cwd = await mkdtemp(join(tmpdir(), "oar-grok-wake-"));
let session: Session | null = null;
try {
  const installation = await grokRuntime.installation();
  if (installation.kind !== "available") { throw new Error("Grok unavailable"); }
  session = await grokRuntime.session(installation, { cwd, env: provider.env });
  const first = await promptAndWait(session, "START_WORK");
  assert.equal(first.kind, "ended");
  await waitForWake(session);
  assert.equal(session.status().value.kind, "idle");
  const next = await promptAndWait(session, "NEXT");
  assert.equal(next.kind, "ended");
  assert.equal(next.outcome.kind, "completed");
  process.stdout.write("Matched remote wake and completed the next prompt.\n");
} finally {
  await session?.dispose();
  await provider.stop();
  await rm(cwd, { recursive: true, force: true });
}
