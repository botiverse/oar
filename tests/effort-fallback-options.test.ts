import assert from "node:assert/strict";
import { expect, test } from "vitest";
import type { AvailableInstallation } from "../packages/oar/src/contracts/installation.js";
import { UnsupportedOptionError } from "../packages/oar/src/index.js";
import { piDurableRefusedSessionOptions } from "../packages/oar/src/runtimes/pi-durable/options.js";
import { refuseSessionOptions } from "../packages/oar/src/shared/session-options.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { allRuntimes } from "../sea-trial/harness/runtimes.js";

function nowhere(id: string): AvailableInstallation {
  return id === "pi" || id === "cursor" ? { kind: "available", via: "bundled" } : { kind: "available", via: "executable", command: "/nonexistent/oar-probe" };
}

test("effortFallback requires effort and rejects values outside the union before opening", () => {
  expect(() => {
    // @ts-expect-error -- Verify runtime validation rejects values outside the union.
    refuseSessionOptions({}, { cwd: "/tmp", effort: "high", effortFallback: "higher" });
  }).toThrow(UnsupportedOptionError);
  expect(() => {
    // @ts-expect-error -- Verify runtime validation rejects empty strings.
    refuseSessionOptions({}, { cwd: "/tmp", effort: "high", effortFallback: "" });
  }).toThrow(UnsupportedOptionError);
  expect(() => {
    refuseSessionOptions({}, { cwd: "/tmp", effortFallback: "lower" });
  }).toThrow(UnsupportedOptionError);
  expect(() => {
    refuseSessionOptions({}, { cwd: "/tmp", effortFallback: "any" });
  }).toThrow(UnsupportedOptionError);
  expect(() => {
    refuseSessionOptions({}, { cwd: "/tmp", effort: "high", effortFallback: "lower" });
  }).not.toThrow();
  expect(() => {
    refuseSessionOptions({}, { cwd: "/tmp", effort: "high", effortFallback: "any" });
  }).not.toThrow();
  expect(piDurableRefusedSessionOptions.effortFallback).toBeDefined();
});

test("effortFallback is accepted only on claude and rejected on all other core runtimes and scriptedRuntime", async () => {
  const scripted = scriptedRuntime({ turn: () => assert.fail("never opened") });
  await expect(scripted.session({ kind: "available", via: "bundled" }, { cwd: "/tmp", effortFallback: "lower" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effortFallback" });
  await expect(scripted.session({ kind: "available", via: "bundled" }, { cwd: "/tmp", effortFallback: "any" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effortFallback" });
  for (const runtime of allRuntimes.list()) {
    // oxlint-disable-next-line no-await-in-loop -- One open at a time keeps the refusal attributable.
    await expect(runtime.session(nowhere(runtime.id), { cwd: "/tmp", effortFallback: "lower" }), runtime.id)
      .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effortFallback" });
    if (runtime.id !== "claude") {
      // oxlint-disable-next-line no-await-in-loop -- Non-claude core runtimes refuse effortFallback.
      await expect(runtime.session(nowhere(runtime.id), { cwd: "/tmp", effort: "high", effortFallback: "lower" }), runtime.id)
        .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effortFallback" });
      // oxlint-disable-next-line no-await-in-loop -- Non-claude core runtimes refuse effortFallback.
      await expect(runtime.session(nowhere(runtime.id), { cwd: "/tmp", effort: "high", effortFallback: "any" }), runtime.id)
        .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effortFallback" });
    }
  }
});
