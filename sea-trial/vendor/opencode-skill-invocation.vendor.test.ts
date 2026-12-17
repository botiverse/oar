import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { opencodeRuntime } from "../../packages/oar/src/runtimes/opencode/index.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { startOpencodeAimock } from "../harness/aimock-acp.js";

const SKILL = "OAR_SKILL_BODY";

describe.skipIf(process.env.OAR_TEST !== "opencode-aimock")("OpenCode direct skill invocation", () => {
  test("native prompt expansion presents the skill body to the model", { timeout: 60_000 }, async () => {
    const f = await startOpencodeAimock(mock => {
      mock.on({ predicate: request => JSON.stringify(request.messages).includes(SKILL) }, { content: "skill invoked" });
      mock.on({ predicate: () => true }, { content: "not invoked" });
    });
    const cwd = path.join(f.env.HOME, "project");
    let session: Session | undefined = undefined;
    let observed = false;
    try {
      const skill = path.join(cwd, ".agents/skills/oar-default");
      await mkdir(skill, { recursive: true });
      await writeFile(path.join(skill, "SKILL.md"), `---\nname: oar-default\ndescription: Invocation control\n---\n${SKILL}\n`);
      const installation = await opencodeRuntime.installation();
      expect(installation.kind).toBe("available");
      if (installation.kind !== "available") { throw new Error("OpenCode installation unavailable"); }
      session = await opencodeRuntime.session(installation, { cwd, env: f.env });
      const outcome = await promptAndWait(session, "/oar-default", { timeoutMs: 30_000 });
      observed = f.raw.some(request => JSON.stringify(request).includes(SKILL));
      expect(observed).toBe(true);
      expect(outcome).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    } finally {
      await session?.dispose();
      const output = path.resolve(process.env.OAR_TRIAL_RUN_DIR ?? "oar-trial-run", "opencode-skill-invocation");
      await mkdir(output, { recursive: true });
      await writeFile(path.join(output, "skill.json"), JSON.stringify({ expected: SKILL, observed, modelRequests: f.raw.length }, null, 2));
      await f.stop();
    }
  });
});
