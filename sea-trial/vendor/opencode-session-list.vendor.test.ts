import { expect, test } from "vitest";
import { opencodeRuntime, experimentalOpencodeListSessions } from "../../packages/oar/src/runtimes/opencode/index.js";
import { sameDirectory } from "../../packages/oar/src/shared/same-directory.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { startOpencodeGitFixture } from "../harness/aimock-acp.js";
import type { Session } from "../../packages/oar/src/contracts/session.js";

test.skipIf(process.env.OAR_TEST !== "opencode-aimock")("OpenCode native session listing finds a completed session by cwd and resumes its id", async () => {
  const fixture = await startOpencodeGitFixture(mock => { mock.onMessage(/native list marker/u, { content: "native list answer" }); });
  let session: Session | undefined = undefined;
  let resumed: Session | undefined = undefined;
  try {
    const installation = await opencodeRuntime.installation();
    expect(installation.kind).toBe("available");
    if (installation.kind !== "available") { throw new Error("OpenCode installation unavailable"); }
    session = await opencodeRuntime.session(installation, { cwd: fixture.cwd, env: fixture.env });
    await promptAndWait(session, "native list marker");
    const id = session.id;
    await session.dispose();
    session = undefined;

    const listed = await experimentalOpencodeListSessions(installation, { cwd: fixture.cwd, env: fixture.env });
    expect(listed.kind).toBe("ok");
    if (listed.kind !== "ok") { return; }
    const native = listed.sessions.find(entry => entry.sessionId === id);
    if (native === undefined) { throw new Error(`OpenCode did not list session ${id}`); }
    // OpenCode v1 can return the physical path for a symlink or a Windows short name.
    expect(sameDirectory(native.cwd, fixture.cwd)).toBe(true);
    expect(native.title).toBeTruthy();

    if (typeof listed.nextCursor === "string") {
      const ended = await experimentalOpencodeListSessions(installation, { cwd: fixture.cwd, cursor: listed.nextCursor, env: fixture.env });
      expect(ended).toMatchObject({ kind: "ok", sessions: [] });
    }

    resumed = await opencodeRuntime.session(installation, { cwd: fixture.cwd, env: fixture.env, resume: id });
    expect(resumed.id).toBe(id);
  } finally {
    await resumed?.dispose();
    await session?.dispose();
    await fixture.stop();
  }
}, 90_000);
