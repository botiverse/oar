/* oxlint-disable eslint/max-statements -- Deterministic concurrent scheduling requires explicit active and release gates. */
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { runBackends } from "../sea-trial/harness/parallel-backends.js";

test("an unexpected worker rejection stops new backends but lets active backends finish", async () => {
  const active = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  const execution = runBackends(["one", "two", "three", "four"], async target => {
    started.push(target);
    if (target === "one") {
      await active.promise;
      throw new Error("scheduler boundary failed");
    }
    if (target === "two") {
      active.resolve();
      await release.promise;
    }
    return target;
  }, 2, 2);
  await active.promise;
  await delay(20);
  release.resolve();

  await expect(execution).rejects.toThrow("scheduler boundary failed");
  expect(started).toEqual(["one", "two"]);
});
