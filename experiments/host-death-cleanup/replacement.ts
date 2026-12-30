// An independent readiness probe in the same directory. Never replay A's
// input or infer anything about whether A's tool side effects committed.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { completed, openAcp, openPi } from "./session.js";

const cwd = process.env.OAR_HOST_DEATH_DIR;
const placement = process.env.OAR_HOST_DEATH_PLACEMENT;
assert.ok(cwd !== undefined && (placement === "acp" || placement === "sdk"));
process.chdir(cwd);
await writeFile("replacement-started", "", { flag: "wx" });
const session = placement === "acp" ? await openAcp(cwd, false) : await openPi(cwd, "sdk");
try {
  await completed(session, "hello");
} finally {
  await session.dispose();
}
await writeFile("replacement-completed", "", { flag: "wx" });
