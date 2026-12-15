import { expect, test } from "vitest";
import { compareSemver, extractSemver, parseSemver } from "../packages/oar/src/shared/semver.js";
import { codexRuntime } from "../packages/oar/src/runtimes/codex/index.js";

test("extractSemver excludes the delimiter and respects the left token boundary", () => {
  expect(extractSemver("v1.2.3")).toBe("1.2.3");
  expect(extractSemver("tool-v1.2.3+build.7")).toBe("1.2.3+build.7");
  expect(extractSemver("tool(v1.2.3-rc.2)")).toBe("1.2.3-rc.2");
  expect(extractSemver("toolv1.2.3")).toBeUndefined();
  expect(extractSemver("x12.3.4")).toBeUndefined();
});

test.each([
  ["1.2.3", "1.2.3"],
  ["v1.2.3-rc.1", "1.2.3-rc.1"],
  ["1.2.3+build.01", "1.2.3+build.01"],
  ["1.2.3-rc.1+build.7", "1.2.3-rc.1+build.7"],
  ["1.2.3-0", "1.2.3-0"],
  ["0.105.0+1.2.3", "0.105.0+1.2.3"],
])("extractSemver accepts and preserves a valid token from %s", (input, expected) => {
  expect(parseSemver(input)).not.toBeNull();
  expect(extractSemver(`runtime ${input}`)).toBe(expected);
});

test.each([
  "01.2.3",
  "1.02.3",
  "1.2.03",
  "1.2.3-01",
  "1.2.3-",
  "1.2.3+",
  "1.2.3-alpha..1",
  "1.2.3+build..1",
  "1.2.3.4",
  "1.2.3+meta+other",
  "0.169.0_preview",
  "_0.169.0",
  "0.169.0-rc_1",
  "0.169.0+build_x",
  "0.105.0+meta+1.2.3",
  "0.105.0+ (node 24.0.0)",
])("invalid version %s is rejected rather than truncated to a valid prefix", (input) => {
  expect(parseSemver(input)).toBeNull();
  expect(extractSemver(`runtime ${input}`)).toBeUndefined();
});

test("numeric identifiers retain precedence beyond the safe-integer range", () => {
  expect(compareSemver("9007199254740993.0.0", "9007199254740992.0.0")).toBeGreaterThan(0);
  expect(compareSemver("1.0.0-9007199254740992", "1.0.0-9007199254740993")).toBeLessThan(0);
  expect(compareSemver("1.0.0-9007199254740993", "1.0.0-alpha")).toBeLessThan(0);
  expect(compareSemver("9007199254740993.0.0", "9007199254740993.0.0")).toBe(0);
});

test("build metadata does not affect precedence", () => {
  expect(compareSemver("1.2.3+one", "1.2.3+two")).toBe(0);
  expect(compareSemver("1.2.3-rc.1+one", "1.2.3+two")).toBeLessThan(0);
});
test("an invalid banner cannot enable a version-gated capability", () => {
  for (const version of ["0.169.0_preview", "_0.169.0", "0.169.0-rc_1", "0.169.0+build_x", "0.105.0+meta+1.2.3", "0.105.0+ (node 24.0.0)"]) {
    expect(codexRuntime.sessionCapabilities({ kind: "available", via: "executable", command: "codex", version }).nativeSessionFile).toBeUndefined();
  }
});
