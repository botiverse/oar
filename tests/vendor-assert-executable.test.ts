import { expect, test } from "vitest";
import { assertExecutableOk } from "../sea-trial/vendor/support/asserts.js";

test("assertExecutableOk passes when result.ok is true", () => {
  expect(() => {
    assertExecutableOk({ ok: true, exitCode: 0, stdout: "ok", stderr: "" }, "CLI ok");
  }).not.toThrow();
});

test("assertExecutableOk includes stdout, stderr, exitCode, and diagnostics when stderr is empty", () => {
  expect(() => {
    assertExecutableOk(
      {
        ok: false,
        exitCode: 1,
        stdout: "kimi\terror: Kimi account usage timed out after 30000ms\n",
        stderr: "",
        diagnostics: { exitCode: 1, signal: null, stderr: "", timeoutMs: 60_000 },
      },
      "CLI account usage kimi",
    );
  }).toThrow(
    String.raw`CLI account usage kimi failed: {"exitCode":1,"stdout":"kimi\terror: Kimi account usage timed out after 30000ms\n","stderr":"","diagnostics":{"exitCode":1,"signal":null,"stderr":"","timeoutMs":60000}}`,
  );
});

test("assertExecutableOk truncates oversized stdout and stderr to their trailing error lines", () => {
  let message = "";
  try {
    assertExecutableOk(
      { ok: false, exitCode: 2, stdout: `${"a".repeat(3000)}TAIL_STDOUT_ERROR`, stderr: `${"b".repeat(3000)}TAIL_STDERR_ERROR` },
      "cmd",
    );
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toMatch(/\.\.\.aaa.*TAIL_STDOUT_ERROR.*\.\.\.bbb.*TAIL_STDERR_ERROR/u);
  expect(message.length).toBeLessThan(4300);
});
