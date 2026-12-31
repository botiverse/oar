import { expect, test } from "vitest";
import { createBubRuntime, createCybionRuntime, createDimRuntime, createFxRuntime, createKiroRuntime, createMiniMaxCodeRuntime, createMorphRuntime, createOmpRuntime, createVibeRuntime } from "../../packages/oar/src/community/index.js";

test.each([
  createBubRuntime(),
  createCybionRuntime({ baseUrl: "https://cybion.test", apiKey: "test" }),
  createDimRuntime(),
  createMiniMaxCodeRuntime(),
  createFxRuntime(),
  createKiroRuntime(),
  createMorphRuntime(),
  createVibeRuntime(),
])("$id refuses ephemeral before opening", async (runtime) => {
  const installation = runtime.id === "cybion" ? { kind: "available", via: "bundled" } as const : { kind: "available", via: "executable", command: "/nonexistent/oar-probe" } as const;
  const reason = runtime.refusedSessionOptions.ephemeral;
  expect(reason).toBeTypeOf("string");
  expect(runtime.sessionCapabilities?.(installation).refusedSessionOptions?.ephemeral).toBe(reason);
  await expect(runtime.session(installation, { cwd: "/tmp", ephemeral: true })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "ephemeral", message: reason });
});

// omp opens an ephemeral session with --no-session (tests/community/omp); it is not refused, but resuming one is.
test("omp takes ephemeral and refuses it with resume before opening", async () => {
  const runtime = createOmpRuntime();
  const installation = { kind: "available", via: "executable", command: "/nonexistent/oar-probe" } as const;
  expect(runtime.refusedSessionOptions.ephemeral).toBeUndefined();
  await expect(runtime.session(installation, { cwd: "/tmp", ephemeral: true, resume: "01a29166-2dc2-7061-a810-ddd984ee9e91" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "ephemeral" });
});
