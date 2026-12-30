// This is the sole Node application process. It is disposable because the
// observer also needs to exercise an abrupt exit while both sessions exist.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { eventually, writeProcessReport } from "../../tests/fixtures/process-tree.js";
import { completed, open, openAcp, openPi } from "./session.js";

const cwd = process.env.OAR_HOST_DEATH_DIR;
const placement = process.env.OAR_HOST_DEATH_PLACEMENT;
const action = process.env.OAR_DESKTOP_ACTION;
assert.ok(cwd !== undefined && (placement === "acp" || placement === "sdk"));
assert.ok(action === "crash" || action === "dispose" || action === "background");
process.chdir(cwd);

async function waitFor(file: string): Promise<void> {
  assert.ok(await eventually(() => existsSync(file), 75_000), `Missing ${file}`);
}

// A helper owned by the application, outside both OAR sessions. Deliberately
// detach it so process exit alone cannot stand in for job cleanup.
const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
  detached: true, stdio: "ignore", windowsHide: true,
});
assert.ok(helper.pid !== undefined);
helper.unref();
writeProcessReport("helper.json", helper.pid);
writeProcessReport("desktop.json", process.pid);

// Open B first and keep the exact same Session until after A's disposal.
// The first provider request belongs to A. B never preloads the tree.
const peerDir = path.join(cwd, "peer");
await mkdir(peerDir);
const peer = placement === "acp" ? await openAcp(peerDir, false) : await openPi(peerDir, "sdk");
const session = await open(placement, cwd, action === "background");
await writeFile("ready", "");
await waitFor("proceed");
if (action === "crash") {
  await writeFile("crashing", "");
  process.kill(process.pid, "SIGKILL");
  assert.fail("unexpected return from SIGKILL");
}
await session.dispose();
await writeFile("disposed", "");
await waitFor("prompt");
await completed(peer, "hello");
await writeFile("answered", "");
await waitFor("stop");
await peer.dispose();
await writeFile("peer-disposed", "");
