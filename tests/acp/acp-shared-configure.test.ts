import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import type { ControlOutcome } from "../../packages/oar/src/contracts/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { configureGrok, supportsGrokLiveConfigure, validateGrokLiveConfigure } from "../../packages/oar/src/runtimes/grok/live-configure.js";
import { fixture, launchId } from "../fixtures/acp-shared-support.js";

async function openPair() {
  const f = await fixture({}, {
    liveConfigureSupported: ({ response }) => supportsGrokLiveConfigure(response),
    validateLiveConfigure: validateGrokLiveConfigure,
    liveConfigure: configureGrok,
  });
  const trace = path.join(f.cwd, "wire.jsonl");
  const env = { FIXTURE_CONFIGURE: "1", FIXTURE_TRACE_FILE: trace };
  const [session, peer] = await Promise.all([f.open("a", { env }), f.open("b", { env })]);
  expect(launchId(session)).toBe(launchId(peer));
  const configure = session.configure?.bind(session);
  assert.ok(configure);
  const wire = async (): Promise<string> => readFile(trace, "utf8");
  return { session, peer, wire, configure };
}

test("a shared ACP configure owns admission before observers can prompt or reconfigure its root", async () => {
  const { session, configure, peer } = await openPair();
  const attempts: Promise<ControlOutcome>[] = [];
  session.rawEvents(record => {
    if (record.kind === "request" && record.body.kind === "configure" && record.body.configuration.model === "m2") {
      attempts.push(session.prompt("overtake"), configure({ model: "m3" }));
    }
  });
  const first = configure({ model: "m2", effort: "high" });
  expect(await peer.configure?.({ model: "peer-only" })).toMatchObject({ kind: "accepted" });
  expect(await first).toMatchObject({ kind: "accepted" });
  expect(await Promise.all(attempts)).toMatchObject([{ kind: "rejected", code: "busy" }, { kind: "rejected", code: "busy" }]);
  expect([session.model().value, session.effort().value, peer.model().value]).toEqual(["m2", "high", "peer-only"]);
});

test("a shared ACP observer's queue waits for the configure response before dispatch", async () => {
  const { session, configure } = await openPair();
  const held: Promise<ControlOutcome>[] = [];
  session.rawEvents(record => {
    if (record.kind === "request" && record.body.kind === "configure") { held.push(session.queue("next")); }
  });
  const result = await configure({ model: "m2" });
  expect(result.kind).toBe("accepted");
  expect(await held[0]).toMatchObject({ kind: "accepted" });
  const prompt = (): number | undefined => session.records().find(record => record.kind === "request" && record.body.kind === "prompt")?.seq;
  await expect.poll(prompt).toBeGreaterThan(result.response.seq);
});

test("disposing a shared ACP session before native dispatch sends no setter", async () => {
  const { session, peer, wire, configure } = await openPair();
  const pending = configure({ model: "m2" });
  await session.dispose();
  expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
  expect(await promptAndWait(peer, "still alive")).toMatchObject({ kind: "ended" });
  expect(await wire()).not.toContain("session/set_model");
});

test("disposal on shared ACP model read-back prevents the effort step and any rollback", async () => {
  const { session, peer, wire, configure } = await openPair();
  const disposals: Promise<void>[] = [];
  session.rawEvents(record => {
    if (record.kind === "frame" && record.body.type === "session/set_model") { disposals.push(session.dispose()); }
  });
  expect(await configure({ model: "m2", effort: "high" })).toMatchObject({ kind: "rejected", code: "disposed" });
  await Promise.all(disposals);
  expect(await promptAndWait(peer, "unaffected")).toMatchObject({ kind: "ended" });
  const log = await wire();
  expect(log.match(/session\/set_model/gu)).toHaveLength(1);
  expect(log).not.toContain("session/set_config_option");
});

test("shared ACP disposal cancels an unanswered setter without waiting for a peer to exit", async () => {
  const { session, peer, wire, configure } = await openPair();
  const pending = configure({ model: "no-reply" });
  await expect.poll(wire).toContain("session/set_model");
  await session.dispose();
  expect(await peer.configure?.({ model: "peer-only" })).toMatchObject({ kind: "accepted" });
  expect(await wire()).toContain("$/cancel_request");
  await expect.poll(() => session.records().some(record => record.kind === "response" && record.body.kind === "rejected" && record.body.code === "disposed")).toBe(true);
  expect(await pending).toMatchObject({ kind: "rejected", code: "disposed" });
  expect(peer.model().value).toBe("peer-only");
});

test("shared ACP configure isolates synchronous observer mutations and sanitizes non-plain inputs", async () => {
  const { session, configure } = await openPair();
  const unsub = session.rawEvents(record => {
    if (record.kind === "request" && record.body.kind === "configure") {
      Object.assign(record.body.configuration, { model: "tampered-model" });
    }
  });
  const accepted = await configure({ model: "m2", effort: "high" });
  unsub();
  expect(accepted).toMatchObject({ kind: "accepted" });
  expect([session.model().value, session.effort().value]).toEqual(["m2", "high"]);

  const nonPlain: unknown = await Reflect.apply(configure, undefined, ["m2"]);
  expect(nonPlain).toMatchObject({ kind: "rejected", code: "unsupported" });
  expect(JSON.stringify(session.records())).not.toContain('"0":"m"');
});
