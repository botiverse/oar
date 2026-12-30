import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ResponseBody, Session, SessionConfiguration, SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import { createOmpRuntime } from "../../../packages/oar/src/community/omp/index.js";
import { asRecord, parseJson, type JsonRecord } from "../../../packages/oar/src/shared/json.js";

// `set_model` and `set_thinking_level` answer success whatever the model then
// runs; `get_state` tells. Shapes: omp 19.8.15.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).toReversed()) { await cleanup(); } });

interface Opened { readonly session: Session; readonly sent: () => JsonRecord[]; readonly running: () => unknown[] }

async function open(scenario = "ok", options: Partial<SessionOptions> = { effort: "low" }): Promise<Opened> {
  const home = mkdtempSync(path.join(tmpdir(), "oar-omp-configure-"));
  cleanups.push(() => { rmSync(home, { recursive: true, force: true }); });
  const command = path.join(home, "omp");
  copyFileSync(new URL("fake-omp.mjs", import.meta.url), command);
  chmodSync(command, 0o755);
  const cwd = path.join(home, "work");
  mkdirSync(cwd);
  const log = path.join(home, "log");
  const session = await createOmpRuntime().session({ kind: "available", via: "executable", command }, { cwd, env: { HOME: home, FAKE_OMP_SCENARIO: scenario, FAKE_OMP_LOG: log }, ...options });
  cleanups.push(async () => { await session.dispose(); });
  return {
    session,
    sent: () => readFileSync(log, "utf8").split("\n").flatMap((line) => asRecord(parseJson(line)) ?? []).filter(({ type }) => type === "set_model" || type === "set_thinking_level"),
    running: () => [session.model().value, session.effort().value],
  };
}

async function configure(session: Session, configuration: SessionConfiguration): Promise<ResponseBody> {
  const result = await session.configure?.(configuration);
  if (result === undefined) { throw new Error("no configure"); }
  return result.response.body;
}

test.skipIf(process.platform === "win32")("a model and a level apply together; an omitted one stays, or goes where the model has none", async () => {
  const { session, sent, running } = await open();
  expect(await configure(session, { model: "aimock/deep", effort: "max" })).toEqual({ kind: "accepted" });
  expect(running()).toEqual(["aimock/deep", "max"]);
  expect(await configure(session, { effort: "low" })).toEqual({ kind: "accepted" });
  expect(await configure(session, { model: "router/vendor/thinker" })).toEqual({ kind: "accepted" });
  expect(running()).toEqual(["router/vendor/thinker", "low"]);
  expect(sent().at(-1)).toMatchObject({ type: "set_model", provider: "router", modelId: "vendor/thinker" });
  expect(await configure(session, { model: "aimock/plain" })).toEqual({ kind: "accepted" });
  expect(running()).toEqual(["aimock/plain", null]);
});

test.skipIf(process.platform === "win32")("null turns thinking off, and asks nothing of a model without levels", async () => {
  const { session, sent, running } = await open();
  expect(await configure(session, { effort: null })).toEqual({ kind: "accepted" });
  expect(running()).toEqual(["aimock/aimock-model", "off"]);
  expect(await configure(session, { model: "aimock/plain", effort: null })).toEqual({ kind: "accepted" });
  expect(running()).toEqual(["aimock/plain", null]);
  expect(sent().map(({ type }) => type)).toEqual(["set_thinking_level", "set_model"]);
});

test.skipIf(process.platform === "win32")("what omp cannot run is refused and leaves the session as it was", async () => {
  const { session, sent, running } = await open();
  expect(await configure(session, { model: "aimock/nope" })).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: "Model not found: aimock/nope" });
  expect(await configure(session, { effort: "medium" })).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: /offers off, low, high/u });
  expect(await configure(session, { effort: "auto" })).toMatchObject({ kind: "rejected", code: "runtime_refused" });
  // Nothing changed so far, so there was nothing to put back.
  expect(sent()).toHaveLength(1);
  expect(await configure(session, { model: "aimock/deep", effort: "medium" })).toMatchObject({ kind: "rejected", code: "runtime_refused", reason: /aimock\/deep has no thinking level "medium"/u });
  expect(running()).toEqual(["aimock/aimock-model", "low"]);
  expect(sent().at(-1)).toMatchObject({ type: "set_model", modelId: "aimock-model", thinkingLevel: "low" });
});

test.skipIf(process.platform === "win32").each([
  ["model-ignored", { model: "aimock/deep" }, /did not apply model aimock\/deep/u],
  ["level-ignored", { effort: "high" }, /runs thinking level low for a requested "high"/u],
])("%s: omp's success is not taken for the change", async (scenario, configuration, reason) => {
  const { session, running } = await open(scenario);
  expect(await configure(session, configuration)).toMatchObject({ kind: "rejected", code: "runtime_refused", reason });
  expect(running()).toEqual(["aimock/aimock-model", "low"]);
});

test.skipIf(process.platform === "win32")("while a change is under way only the queue takes input, and it runs on the new model", async () => {
  const { session } = await open("configure-slow");
  const pending = configure(session, { model: "aimock/deep" });
  expect(await configure(session, { effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect((await session.prompt("now")).response.body).toMatchObject({ kind: "rejected", code: "busy" });
  expect((await session.compact?.())).toMatchObject({ kind: "rejected", code: "busy" });
  expect((await session.queue("next")).response.body).toMatchObject({ kind: "accepted" });
  expect(await pending).toEqual({ kind: "accepted" });
  await vi.waitFor(() => { expect(session.status().value.kind).toBe("idle"); expect(session.records().some((record) => record.kind === "request" && record.body.kind === "prompt" && record.body.input === "next")).toBe(true); }, 10_000);
  const records = session.records();
  const answered = records.findIndex((record) => record.kind === "response" && record.body.kind === "accepted" && records.some((other) => other.kind === "request" && other.id === record.requestId && other.body.kind === "configure"));
  expect(records.findIndex((record) => record.kind === "request" && record.body.kind === "prompt" && record.body.input === "next")).toBeGreaterThan(answered);
});

test.skipIf(process.platform === "win32")("omp exiting during a change is reported as the exit", async () => {
  const { session } = await open("configure-exits");
  expect(await configure(session, { model: "aimock/deep" })).toMatchObject({ kind: "rejected", code: "runtime_exited" });
});

test.skipIf(process.platform === "win32")("a malformed configuration is refused without asking omp, a running turn or not", async () => {
  const { session, sent } = await open();
  await session.prompt("slow please");
  for (const configuration of [{}, { model: "no-provider" }, { model: "aimock/" }, { model: "/m" }, { model: "a/b\0" }, { effort: " " }]) {
    expect(await configure(session, configuration)).toMatchObject({ kind: "rejected", code: "unsupported" });
  }
  expect(await configure(session, { effort: "high" })).toMatchObject({ kind: "rejected", code: "busy" });
  expect(sent()).toEqual([]);
});
