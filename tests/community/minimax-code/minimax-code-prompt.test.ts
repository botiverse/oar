import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { createMiniMaxCodeRuntime } from "../../../packages/oar/src/community/minimax-code/index.js";
import { promptAndWait } from "../../../packages/oar/src/observe/turns.js";
import { fixture } from "../../fixtures/acp-session-support.js";
import { writeFakeNodeBin } from "../../fixtures/fake-node-bin.js";

test.each([true, false])("private instructions are gone after the opening settles (fail: %s)", async (fail) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "mcode-test-"));
  try {
    const command = writeFakeNodeBin(cwd, "mcode", `
      import { writeFileSync, readFileSync, statSync } from "node:fs";
      import assert from "node:assert/strict";
      const args = process.argv.slice(2);
      assert.deepEqual(args.slice(0, 2), ["acp", "--append-system-prompt-file"]);
      assert.equal(args.length, 3);
      if (process.platform !== "win32") assert.equal(statSync(args[2]).mode & 0o777, 0o600);
      assert.equal(readFileSync(args[2], "utf8"), "private\\n第二行");
      writeFileSync("seen", args[2]);
      if (${String(fail)}) process.exit(1);
      await import(${JSON.stringify(pathToFileURL(fixture).href)});
    `);
    const runtime = createMiniMaxCodeRuntime();
    const open = runtime.session({ kind: "available", via: "executable", command }, { cwd, appendSystemPrompt: "private\n第二行" });
    if (fail) {
      await expect(open).rejects.toThrow();
    } else {
      const session = await open;
      try {
        expect(existsSync(readFileSync(path.join(cwd, "seen"), "utf8"))).toBe(false);
        const turn = await promptAndWait(session, "permission", { timeoutMs: 5000 });
        assert.equal(turn.kind, "ended");
        expect(turn.text).toBe("permission:always");
      } finally { await session.dispose(); }
    }
    expect(existsSync(readFileSync(path.join(cwd, "seen"), "utf8"))).toBe(false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
