import { expect, test } from "vitest";
import { createBubRuntime, createCybionRuntime, createDimRuntime, createFxRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createOiRuntime, createOmpRuntime, createVibeRuntime } from "../../packages/oar/src/community/index.js";

test.each([
  createBubRuntime(), createCybionRuntime({ baseUrl: "https://cybion.test", apiKey: "test" }), createDimRuntime(), createFxRuntime(),
  createMiniMaxCodeRuntime(), createMorphRuntime(), createOiRuntime(), createOmpRuntime(), createVibeRuntime(),
])("$id declares and refuses an open readback budget before launch", async runtime => {
  const installation = runtime.id === "cybion" ? { kind: "available", via: "bundled" } as const : { kind: "available", via: "executable", command: "./nonexistent" } as const;
  const message = runtime.refusedSessionOptions.openReadbackTimeoutMs;
  expect(message).toBeTypeOf("string");
  await expect(runtime.session(installation, { cwd: process.cwd(), openReadbackTimeoutMs: 60_000 }))
    .rejects.toMatchObject({ option: "openReadbackTimeoutMs", message });
});
