import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { opencodeRuntime } from "../../packages/oar/src/runtimes/opencode/index.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { extractSemver } from "../../packages/oar/src/shared/semver.js";
import { startOpencodeGitFixture } from "../harness/aimock-acp.js";

const SKILL = "OAR_SKILL_BODY";
const CUSTOM = "OAR_CUSTOM_COMMAND_BODY";

describe.skipIf(process.env.OAR_TEST !== "opencode-aimock")("OpenCode direct skill invocation", () => {
  test.for([
    { mode: "default", flags: "" },
    { mode: "user-hidden", flags: "user-invocable: false\n" },
    { mode: "model-hidden", flags: "disable-model-invocation: true\n" },
    { mode: "collision", flags: "" },
  ] as const)("native prompt expansion selects bodies: $mode", { timeout: 60_000 }, async ({ mode, flags }) => {
    const f = await startOpencodeGitFixture(mock => {
      mock.on({ predicate: request => JSON.stringify(request.messages).includes(SKILL) }, { content: "skill invoked" });
      mock.on({ predicate: request => JSON.stringify(request.messages).includes(CUSTOM) }, { content: "custom command invoked" });
      mock.on({ predicate: () => true }, { content: "not invoked" });
    });
    const cwd = f.cwd;
    let session: Session | undefined = undefined;
    try {
      const skill = path.join(cwd, ".agents/skills/oar-default");
      await mkdir(skill, { recursive: true });
      await writeFile(path.join(skill, "SKILL.md"), `---\nname: oar-default\ndescription: Invocation control\n${flags}---\n${SKILL}\n`);
      if (mode === "collision") {
        const command = path.join(cwd, ".opencode/commands");
        await mkdir(command, { recursive: true });
        await writeFile(path.join(command, "oar-default.md"), `---\ndescription: Custom collision\n---\n${CUSTOM}\n`);
      }
      const installation = await opencodeRuntime.installation();
      expect(installation.kind).toBe("available");
      if (installation.kind !== "available") { throw new Error("OpenCode installation unavailable"); }
      const version = extractSemver(installation.via === "executable" ? installation.version : undefined);
      const major = version === undefined ? 0 : Number(version.split(".")[0]);
      const minor = version === undefined ? 0 : Number(version.split(".")[1]);
      const direct = major === 1 || (major === 2 && minor >= 4);
      const expected = mode === "collision" ? (major === 1 ? [CUSTOM] : []) : (direct ? [SKILL] : []);
      session = await opencodeRuntime.session(installation, { cwd, env: f.env });
      const outcome = await promptAndWait(session, "/oar-default", { timeoutMs: 30_000 });
      const bodies = [SKILL, CUSTOM].filter(body => f.raw.some(request => JSON.stringify(request).includes(body)));
      expect(bodies).toEqual(expected);
      expect(outcome).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    } finally {
      await session?.dispose();
      await f.stop();
    }
  });
});
