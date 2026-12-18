/**
 * Probe Claude's live model and effort controls without making a model turn.
 *
 * The control channel acknowledges `set_model` and `apply_flag_settings` with
 * a bare success response. The only authoritative result is the subsequent
 * `get_settings` read-back, so this probe asserts the read-back after every
 * change and keeps only its model and effort fields in the evidence.
 *
 * Run with `node --import tsx experiments/claude-live-configure-settings.ts`.
 * No prompt is sent and no provider request is made.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { asRecord, parseJson, type JsonRecord } from "../packages/oar/src/shared/json.js";

interface JsonLinesChild {
  send(message: JsonRecord): void;
  next(predicate: (message: JsonRecord) => boolean, timeoutMs?: number): Promise<JsonRecord | null>;
  stop(): Promise<void>;
}

function jsonLines(command: string, args: readonly string[]): JsonLinesChild {
  const child = spawn(command, [...args], { env: { ...process.env, CLAUDECODE: undefined }, stdio: ["pipe", "pipe", "ignore"] });
  const waiters: { readonly predicate: (message: JsonRecord) => boolean; readonly resolve: (message: JsonRecord | null) => void }[] = [];
  const exited = Promise.withResolvers<void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = asRecord(parseJson(line));
    if (message === null) { return; }
    for (const waiter of waiters.filter((candidate) => candidate.predicate(message))) {
      const index = waiters.indexOf(waiter);
      if (index !== -1) { waiters.splice(index, 1); }
      waiter.resolve(message);
    }
  });
  child.once("exit", () => { exited.resolve(); });
  return {
    send(message): void { child.stdin.write(`${JSON.stringify(message)}\n`); },
    async next(predicate, timeoutMs = 30_000): Promise<JsonRecord | null> {
      const { promise, resolve } = Promise.withResolvers<JsonRecord | null>();
      const waiter = { predicate, resolve };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) { waiters.splice(index, 1); }
        resolve(null);
      }, timeoutMs);
      const result = await promise.finally(() => { clearTimeout(timer); });
      return result;
    },
    async stop(): Promise<void> {
      child.stdin.end();
      child.kill();
      await exited.promise;
    },
  };
}

function claudeProcess(): JsonLinesChild {
  return jsonLines("claude", [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--dangerously-skip-permissions", "--session-id", randomUUID(), "--model", "sonnet", "--effort", "low",
  ]);
}

async function control(child: JsonLinesChild, request: JsonRecord, sent: JsonRecord[]): Promise<JsonRecord> {
  const requestId = `oar-probe-${randomUUID()}`;
  sent.push(request);
  const answer = child.next((message) => message.type === "control_response" && asRecord(message.response)?.request_id === requestId);
  child.send({ type: "control_request", request_id: requestId, request });
  const message = await answer;
  const response = asRecord(message?.response);
  assert.ok(response !== null, `Claude did not answer ${String(request.subtype)}`);
  return response;
}

function applied(answer: JsonRecord): { readonly model: unknown; readonly effort: unknown } {
  const settings = asRecord(answer.response);
  const actual = asRecord(settings?.applied);
  assert.ok(actual !== null, "get_settings did not return response.applied");
  return { model: actual.model, effort: actual.effort };
}

async function readApplied(child: JsonLinesChild, sent: JsonRecord[]): Promise<{ readonly model: unknown; readonly effort: unknown }> {
  return applied(await control(child, { subtype: "get_settings" }, sent));
}

const sent: JsonRecord[] = [];
const child = claudeProcess();
try {
  const initial = await readApplied(child, sent);
  assert.equal(typeof initial.model, "string");
  assert.equal(initial.effort, "low");

  const modelAnswer = await control(child, { subtype: "set_model", model: "opus" }, sent);
  assert.equal(modelAnswer.subtype, "success");
  const opus = await readApplied(child, sent);
  assert.match(String(opus.model), /opus/iu);

  const effortAnswer = await control(child, { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }, sent);
  assert.equal(effortAnswer.subtype, "success");
  const high = await readApplied(child, sent);
  assert.equal(high.effort, "high");

  // Claude can acknowledge an unsupported level while keeping the previous
  // setting. A success response alone therefore cannot confirm the change.
  const unknownAnswer = await control(child, { subtype: "apply_flag_settings", settings: { effortLevel: "bogus" } }, sent);
  assert.equal(unknownAnswer.subtype, "success");
  const afterUnknown = await readApplied(child, sent);
  assert.equal(afterUnknown.effort, high.effort);

  const finalModelAnswer = await control(child, { subtype: "set_model", model: "haiku" }, sent);
  assert.equal(finalModelAnswer.subtype, "success");
  const haiku = await readApplied(child, sent);
  assert.match(String(haiku.model), /haiku/iu);
  assert.ok(haiku.effort === null || typeof haiku.effort === "string");

  const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.trim();
  console.log(JSON.stringify({
    claudeVersion: version,
    noModelTurn: true,
    sequence: [
      { request: { subtype: "set_model", model: "opus" }, acknowledged: modelAnswer.subtype, applied: opus },
      { request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }, acknowledged: effortAnswer.subtype, applied: high },
      { request: { subtype: "apply_flag_settings", settings: { effortLevel: "bogus" } }, acknowledged: unknownAnswer.subtype, applied: afterUnknown },
      { request: { subtype: "set_model", model: "haiku" }, acknowledged: finalModelAnswer.subtype, applied: haiku },
    ],
    controlRequestSubtypes: sent.map((request) => request.subtype),
  }, null, 2));
} finally {
  await child.stop();
}
