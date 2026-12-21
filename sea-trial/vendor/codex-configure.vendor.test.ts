/* oxlint-disable import/max-dependencies -- Drives one real app-server session with a scripted provider. */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { codexRuntime, promptAndWait, type Session } from "../../packages/oar/src/index.js";
import { startCodexAimock } from "../harness/aimock.js";
import { removeFixtureDirectory } from "../harness/fixture-directory-cleanup.js";
import { expectAvailable } from "./support/asserts.js";

const codexInstallation = codexRuntime.installation;
const codexSession = codexRuntime.session;

describe.skipIf(process.env.OAR_TEST !== "codex-aimock")("codex Session.configure", () => {
  test("between-turn model and effort changes are confirmed by thread/settings/updated and the next turn runs", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "oar-codex-configure-"));
    const env = await startCodexAimock((mock) => { mock.onMessage(/[\s\S]*/u, { content: "ok" }); });
    const installation = await codexInstallation();
    expectAvailable(installation, "codex");
    const aimockEnv = env.env;
    if (aimockEnv === undefined) { throw new Error("startCodexAimock returned no env"); }
    let session: Session | undefined = undefined;
    try {
      session = await codexSession(installation, { cwd: directory, env: aimockEnv });
      expect("configure" in session).toBe(true);
      const effort = await session.configure?.({ effort: "high" });
      expect(effort).toMatchObject({ kind: "accepted" });
      expect(session.effort().value).toBe("high");
      const clear = await session.configure?.({ effort: null });
      expect(clear).toMatchObject({ kind: "rejected", code: "unsupported" });
      expect(session.effort().value).toBe("high");
      const modelAndEffort = await session.configure?.({ model: "gpt-5.1", effort: "low" });
      expect(modelAndEffort).toMatchObject({ kind: "accepted" });
      expect(session.model().value).toBe("gpt-5.1");
      expect(session.effort().value).toBe("low");
      expect(await session.configure?.({ model: "gpt-5.1", effort: "low" })).toMatchObject({ kind: "accepted" });
      expect(await session.configure?.({ model: "gpt-5.1" })).toMatchObject({ kind: "accepted" });
      expect([session.model().value, session.effort().value]).toEqual(["gpt-5.1", "low"]);
      expect(await promptAndWait(session, "hello", { timeoutMs: 30_000 })).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    } finally {
      await session?.dispose();
      await env.stop();
      await removeFixtureDirectory(directory, "codex-configure");
    }
  }, 120_000);
});
