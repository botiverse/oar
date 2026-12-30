// Run with Node directly. A TS loader could itself need another process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const cwd = process.env.OAR_HOST_DEATH_DIR;
assert.ok(cwd !== undefined);
const child = spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync('tool-started', 'ok')"], {
  cwd, windowsHide: true, stdio: "ignore", timeout: 5000,
});
let code = "ok";
if (child.error === undefined) {
  assert.equal(child.status, 0);
} else {
  assert.ok("code" in child.error && typeof child.error.code === "string");
  assert.equal(child.status, null);
  assert.equal(child.pid, 0);
  ({ code } = child.error);
}
writeFileSync(path.join(cwd, "admission"), code, { flag: "wx" });
