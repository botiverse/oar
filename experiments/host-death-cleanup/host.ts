import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { open } from "./session.js";

// The supervisor releases the first barrier only after job assignment.
// On the crash path the host dies waiting at the second barrier.
const cwd = process.env.OAR_HOST_DEATH_DIR;
const placement = process.env.OAR_HOST_DEATH_PLACEMENT;
assert.ok(cwd !== undefined && placement !== undefined);
process.chdir(cwd);
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const start = await lines.next();
assert.ok(start.done !== true, "supervisor closed the startup pipe");
// .NET Framework's redirected StandardInput can start with a UTF-8
// preamble on a UTF-8 console. Strip it once, only on the first line.
assert.equal(start.value.replace(/^\uFEFF/u, ""), "open");
const session = await open(placement, cwd);
await writeFile("ready", "");
const stop = await lines.next();
assert.equal(stop.value, "dispose");
input.close();
await session.dispose();
await writeFile("disposed", "");
