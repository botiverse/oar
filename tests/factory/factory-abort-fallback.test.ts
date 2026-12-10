/* oxlint-disable eslint/max-statements -- Multi-step abort fallback lifecycle test. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { createFactorySession } from "../../packages/oar/src/runtimes/factory/session.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const fakeDroid = path.resolve(import.meta.dirname, "../fixtures/fake-droid.mjs");
const open: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(async (close) => { await close(); })); });

it("a refused second abort does not prevent turn completion from disarming the first abortFallback", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-fake-droid-"));
  const command = fakeAgentBinary(dir, [fakeDroid]);
  const opened = await createFactorySession({ abortFallbackMs: 300 })(
    { kind: "available", via: "executable", command },
    { cwd: dir, env: { FAKE_DROID_MODE: "refuse-second-interrupt", FAKE_DROID_TURN_MS: "10000" } },
  );
  open.push(async () => { await opened.dispose(); rmSync(dir, { recursive: true, force: true }); });

  const first = await opened.prompt("first");
  const abort1 = await opened.abort();
  expect(abort1.response.body).toEqual({ kind: "accepted" });
  const abort2 = await opened.abort();
  expect(abort2.response.body).toMatchObject({ kind: "rejected", code: "runtime_refused" });

  expect(await awaitTurnEnd(opened, first.request.seq)).toEqual({ kind: "aborted" });
  // Past the 300 ms abortFallbackMs deadline: the healthy process must not be killed.
  await sleep(450);
  expect(opened.records().some(record => record.kind === "response" && record.body.kind === "exited")).toBe(false);
  const next = await opened.prompt("still-alive");
  expect(next.response.body.kind).toBe("accepted");
});
