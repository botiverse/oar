/**
 * Codex native evidence for the Session.configure design gate.
 *
 * The host has an active turn, a native queued follow-up, and a settings
 * update in flight. The important observation is the order of the native
 * acknowledgement and the queued turn's provider request. The provider is
 * local and scripted, so this burns no model tokens.
 *
 * Run on Windows with `OAR_CODEX_BIN=codex.cmd pnpm tsx
 * experiments/codex-configure-queue-order.ts` or point OAR_CODEX_BIN at a
 * native Codex executable on another platform.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { codexFixture } from "./sharing/codex-fixture.js";
import { asRecord, type JsonRecord } from "../packages/oar/src/shared/json.js";

const output = path.resolve(process.argv[2] ?? "oar-trial-run/codex-configure-queue-order");
await mkdir(output, { recursive: true });

const fixture = await codexFixture();
const report: JsonRecord = {
  at: new Date().toISOString(),
  installation: fixture.installation,
  observations: {},
};

try {
  const client = await fixture.connect();
  const threadId = await fixture.open(client, "A", { withMcp: false });
  const baselineSettings = await fixture.request(client, "thread/settings/update", { threadId, effort: "low" });
  await fixture.timing.until(() => fixture.events.some((event) => event.method === "thread/settings/updated"
    && event.params.threadId === threadId && asRecord(event.params.threadSettings)?.effort === "low"), "baseline settings notification");
  const firstTurnId = await fixture.start(client, threadId, "A_hold");
  await fixture.timing.until(() => fixture.gates.has("A_hold"), "first provider request is held");

  const queued = await fixture.request(client, "thread/queue/add", {
    threadId,
    input: [{ type: "text", text: "OAR_SHARE_A_queued" }],
    clientUserMessageId: "queued-follow-up",
  });
  const settings = await fixture.request(client, "thread/settings/update", { threadId, effort: "high" });
  await fixture.timing.until(() => fixture.events.some((event) => event.method === "thread/settings/updated"
    && event.params.threadId === threadId && asRecord(event.params.threadSettings)?.effort === "high"), "settings acknowledgement notification");

  // Releasing the first provider call lets Codex drain its native queue.
  fixture.gates.get("A_hold")?.resolve();
  await fixture.timing.until(() => fixture.events.filter((event) => event.method === "turn/completed"
    && event.params.threadId === threadId).length >= 2, "queued follow-up completed");

  const turns = fixture.events.filter((event) => event.params.threadId === threadId
    && (event.method === "turn/started" || event.method === "turn/completed" || event.method === "thread/settings/updated"));
  const providerRequests = fixture.provider.raw.filter((entry) => entry.path.endsWith("/responses"))
    .map((entry) => {
      const body = asRecord(entry.body);
      const input = Array.isArray(body?.input) ? body.input : [];
      const userText = input.flatMap((item) => {
        const message = asRecord(item);
        return message?.role === "user" && Array.isArray(message.content)
          ? message.content.flatMap((part) => typeof asRecord(part)?.text === "string" ? [String(asRecord(part)?.text)] : [])
          : [];
      }).at(-1) ?? "";
      const key = /OAR_SHARE_A_(?<key>hold|queued)/u.exec(userText)?.groups?.key;
      return { key, model: body?.model, reasoningEffort: asRecord(body?.reasoning)?.effort };
    }).filter((entry) => entry.key !== undefined);
  const settingsIndex = fixture.events.findIndex((event) => event.method === "thread/settings/updated"
    && event.params.threadId === threadId && asRecord(event.params.threadSettings)?.effort === "high");
  const queuedTurnIndex = fixture.events.findIndex((event) => event.method === "turn/started"
    && event.params.threadId === threadId && asRecord(event.params.turn)?.id !== firstTurnId);

  report.observations = {
    baselineSettings,
    queued,
    settings,
    firstTurnId,
    turns,
    providerRequests,
    settingsBeforeQueuedTurn: settingsIndex !== -1 && queuedTurnIndex !== -1 && settingsIndex < queuedTurnIndex,
  };
  assert.deepStrictEqual(baselineSettings, {}, "Codex baseline settings update should acknowledge with an empty result");
  assert.equal(asRecord(queued.queuedSubmission)?.clientUserMessageId, "queued-follow-up", "Codex must accept the native queue entry");
  assert.deepStrictEqual(settings, {}, "Codex settings update should acknowledge with an empty result");
  assert.equal(providerRequests.length >= 2, true, "both provider turns must be observed");
  const [firstRequest] = providerRequests;
  const lastRequest = providerRequests.at(-1);
  assert.equal(firstRequest?.key, "hold", "the first provider request must belong to the active turn");
  assert.equal(firstRequest.reasoningEffort, "low", "the active turn must use the baseline effort");
  assert.equal(lastRequest?.key, "queued", "the final provider request must belong to the queued turn");
  assert.equal(lastRequest.reasoningEffort, "high", "the already queued turn must use the later effort");
  assert.notEqual(settingsIndex, -1, "settings notification must be observed");
  assert.notEqual(queuedTurnIndex, -1, "queued turn start must be observed");
  assert.equal(settingsIndex < queuedTurnIndex, true, "settings notification must precede queued turn start");
} catch (error) {
  report.error = String(error);
  process.exitCode = 1;
  process.stderr.write(`${String(report.error)}\n`);
} finally {
  report.events = fixture.events;
  report.provider = fixture.provider.raw;
  report.calls = fixture.calls;
  try {
    await writeFile(path.join(output, "evidence.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await fixture.stop();
  }
}

if (report.error === undefined) {
  process.stdout.write(`${JSON.stringify(report.observations, null, 2)}\n`);
}
