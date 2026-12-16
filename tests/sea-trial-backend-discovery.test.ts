import { expect, test, vi } from "vitest";
import { runAll } from "../sea-trial/all.js";
import { parseAllArgs, parseSeaTrialArgs } from "../sea-trial/cli.js";
import { isBackendId, supportedBackendIds } from "../sea-trial/harness/backend-ids.js";
import { runSeaTrial } from "../sea-trial/main.js";

function output() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (text: string) => { stdout += text; return true; } },
      stderr: { write: (text: string) => { stderr += text; return true; } },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

test("supported backend discovery is sorted, unique, and covers non-default selectors", () => {
  const ids = supportedBackendIds();
  expect(ids).toEqual(ids.toSorted());
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("antigravity-aimock");
  expect(ids).toContain("cursor");
  expect(ids).toContain("mock");
  for (const id of ids) { expect(isBackendId(id)).toBe(true); }
});

test("both parsers recognize backend-only discovery", () => {
  expect(parseSeaTrialArgs(["--list-backends"], {})).toEqual({ kind: "list-backends" });
  expect(parseAllArgs(["--list-backends"], {})).toEqual({ kind: "list-backends" });
});

test("single-backend discovery starts no fixture or trace", async () => {
  const out = output();
  const selectBackend = vi.fn(async () => { throw new Error("must not select"); });
  const openTrace = vi.fn(() => { throw new Error("must not trace"); });
  expect(await runSeaTrial(["--list-backends"], {}, out.io, {
    selectBackend,
    openTrace,
    record: () => {},
    runSuite: async () => [],
  })).toBe(0);
  expect(selectBackend).not.toHaveBeenCalled();
  expect(openTrace).not.toHaveBeenCalled();
  expect(out.stdout()).toBe(`${supportedBackendIds().join("\n")}\n`);
  expect(out.stderr()).toBe("");
});

test("batch backend discovery creates no run directory or child", async () => {
  const out = output();
  const resolveRunDir = vi.fn(() => { throw new Error("must not create artifacts"); });
  const execute = vi.fn(async () => { throw new Error("must not launch"); });
  expect(await runAll(["--list-backends"], {}, out.io, { resolveRunDir, execute })).toBe(0);
  expect(resolveRunDir).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(out.stdout()).toBe(`${supportedBackendIds().join("\n")}\n`);
  expect(out.stderr()).toBe("");
});
