import { afterEach, expect, test, vi } from "vitest";
import { timeoutOption } from "../packages/cli/src/timeout-option.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

test("a positive integer within Node's timer limit is the timeout; an absent one stays absent", () => {
  expect(timeoutOption(undefined)).toBeUndefined();
  expect(timeoutOption("1")).toBe(1);
  expect(timeoutOption("2147483647")).toBe(2_147_483_647);
  expect(process.exitCode).toBeUndefined();
});

test.each(["2147483648", "99999999999", "0", "-5", "1.5", "abc", ""])("%j is refused before any runtime runs", (value) => {
  const written: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
  expect(timeoutOption(value)).toBeNull();
  expect(process.exitCode).toBe(1);
  expect(written).toEqual(["--timeout must be a positive integer number of milliseconds, at most 2147483647\n"]);
});
