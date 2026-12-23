import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ModelConfirmationError, UnsupportedOptionError, type Session, type SessionOptions } from "../../packages/oar/src/contracts/index.js";
import { createFactorySession } from "../../packages/oar/src/runtimes/factory/session.js";
import { fakeAgentBinary } from "../fixtures/process-tree.js";

const fakeDroid = path.resolve(import.meta.dirname, "../fixtures/fake-droid.mjs");

async function session(extra: Pick<SessionOptions, "effort" | "model" | "resume">): Promise<Session> {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-fake-droid-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  const command = fakeAgentBinary(dir, [fakeDroid]);
  const opened = await createFactorySession()({ kind: "available", via: "executable", command }, { cwd: dir, env: { FAKE_DROID_MODE: "narrow-efforts" }, ...extra });
  onTestFinished(async () => { await opened.dispose(); });
  return opened;
}

it("an effort the model does not list is refused although droid reports it applied; a listed one opens", async () => {
  for (const extra of [{ effort: "medium" }, { effort: "low", model: "no-efforts" }, { effort: "medium", resume: "33333333-0000-4000-8000-000000000001" }]) {
    // oxlint-disable-next-line no-await-in-loop -- One droid at a time.
    const refused = await session(extra).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(UnsupportedOptionError);
    expect(refused).toMatchObject({ option: "effort" });
  }
  const opened = await session({ effort: "low" });
  expect(opened.effort().value).toBe("low");
  // An unknown model is still the model's error, not the effort's.
  await expect(session({ effort: "medium", model: "no-such-model" })).rejects.toBeInstanceOf(ModelConfirmationError);
});
