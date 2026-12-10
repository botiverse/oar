import { expect, test } from "vitest";
import { createRuntimeRegistry, defineRuntime } from "../packages/oar/src/index.js";
import { runtimeNamed } from "../packages/cli/src/runtime-named.js";

const registry = createRuntimeRegistry(["alpha", "beta"].map((id) => defineRuntime({
  id,
  brand: { name: id, icon: null },
  session: async () => { await Promise.resolve(); throw new Error("not exercised"); },
})));

const fail = (message: string): never => { throw new Error(message); };

test("a known id names its runtime", () => {
  expect(runtimeNamed(registry, "beta", fail).id).toBe("beta");
});

test("an unknown id is a usage error listing the known ids, not an uncaught registry error", () => {
  expect(() => runtimeNamed(registry, "aplha", fail)).toThrow("error: unknown runtime 'aplha' (known: alpha, beta)");
});
