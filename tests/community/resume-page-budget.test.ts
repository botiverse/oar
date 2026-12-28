import { expect, test } from "vitest";
import { createBubRuntime, createCybionRuntime, createDimRuntime, createFxRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createOiRuntime, createOmpRuntime, createVibeRuntime } from "../../packages/oar/src/community/index.js";

test.each([
  createBubRuntime(), createMiniMaxCodeRuntime(), createOiRuntime(), createVibeRuntime(),
])("$id validates the page budget before launch", async runtime => {
  expect(runtime.refusedSessionOptions.resumeCwdPageTimeoutMs).toBeUndefined();
  await expect(runtime.session({ kind: "available", via: "executable", command: "./nonexistent" }, { cwd: process.cwd(), resumeCwdPageTimeoutMs: 0 }))
    .rejects.toMatchObject({ option: "resumeCwdPageTimeoutMs" });
});

test.each([
  createCybionRuntime({ baseUrl: "https://cybion.test", apiKey: "test" }), createDimRuntime(), createFxRuntime(), createMorphRuntime(), createOmpRuntime(),
])("$id declares and refuses page budgets before launch", async runtime => {
  const installation = runtime.id === "cybion" ? { kind: "available", via: "bundled" } as const : { kind: "available", via: "executable", command: "./nonexistent" } as const;
  const message = runtime.refusedSessionOptions.resumeCwdPageTimeoutMs;
  expect(message).toBeTypeOf("string");
  await expect(runtime.session(installation, { cwd: process.cwd(), resumeCwdPageTimeoutMs: 60_000 }))
    .rejects.toMatchObject({ option: "resumeCwdPageTimeoutMs", message });
});
