import { expect, test } from "vitest";
import { createBubRuntime, createCybionRuntime, createDimRuntime, createFxRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createVibeRuntime } from "../../packages/oar/src/community/index.js";

test.each([
  createBubRuntime(),
  createCybionRuntime({ baseUrl: "https://cybion.test", apiKey: "test" }),
  createDimRuntime(),
  createMiniMaxCodeRuntime(),
  createFxRuntime(),
  createMorphRuntime(),
  createVibeRuntime(),
])("$id refuses ephemeral before opening", async (runtime) => {
  const installation = runtime.id === "cybion" ? { kind: "available", via: "bundled" } as const : { kind: "available", via: "executable", command: "/nonexistent/oar-probe" } as const;
  const reason = runtime.refusedSessionOptions.ephemeral;
  expect(reason).toBeTypeOf("string");
  expect(runtime.sessionCapabilities?.(installation).refusedSessionOptions?.ephemeral).toBe(reason);
  await expect(runtime.session(installation, { cwd: "/tmp", ephemeral: true })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "ephemeral", message: reason });
});
