/* oxlint-disable eslint/max-statements -- One process checks passthrough, status, and evidence together. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { fakeAgentBinary } from "./fixtures/process-tree.js";

test("the logging executable preserves output, exit status, and bounded raw evidence", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "oar-logging-executable-"));
  try {
    const log = path.join(dir, "calls.jsonl");
    const command = fakeAgentBinary(dir, [fileURLToPath(new URL("fixtures/logging-executable.mjs", import.meta.url))]);
    const result = spawnSync(command, ["-e", "console.log('synthetic stdout'); console.error('synthetic stderr')"], {
      encoding: "utf8",
      env: { ...process.env, OAR_WRAPPED_COMMAND: process.execPath, OAR_WRAPPED_LOG: log },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("synthetic stdout\n");
    expect(result.stderr).toBe("synthetic stderr\n");
    const evidence: unknown = JSON.parse(readFileSync(log, "utf8"));
    expect(evidence).toMatchObject({ status: 0, signal: null, stdout: "synthetic stdout\n", stderr: "synthetic stderr\n", stdoutTruncated: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
