import { createPiDurableRuntime } from "../packages/oar/src/pi-durable.js";
import assert from "node:assert/strict";
import { test } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai-durable/models";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import { defineRuntime, runtimeBrandIcon, runtimeBrands, type RuntimeBrand } from "../packages/oar/src/index.js";
import { allRuntimes } from "../sea-trial/harness/runtimes.js";
import { startMockSession } from "../sea-trial/fixtures/mock-session.js";

async function durableFixture() {
  const models = createModels();
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  const durable = createPiDurableRuntime({ harness, models });
  return { harness, durable };
}

function assertBrandWithoutIcon(brand: RuntimeBrand) {
  assert.equal(brand.icon, null);
  assert.equal(brand.icons, undefined);
  assert.equal(runtimeBrandIcon(brand, "light"), null);
  assert.equal(runtimeBrandIcon(brand, "dark"), null);
}

test("built-in runtimes expose their registered brands without bundled icons", async () => {
  const { harness, durable } = await durableFixture();
  try {
    for (const [id, registered] of Object.entries(runtimeBrands)) {
      const { brand } = id === durable.id ? durable : allRuntimes.require(id);
      assert.equal(registered, brand);
      assert.ok(brand.name.length > 0);
      assertBrandWithoutIcon(brand);
    }
  } finally { await harness.close(BACKGROUND_CONTEXT); }
});

test("custom runtimes receive a neutral brand and can provide their own", () => {
  assert.deepEqual(defineRuntime({ id: "custom", session: startMockSession }).brand, { name: "custom", icon: null });
  const brand = { name: "My runtime", icon: "data:image/svg+xml,test" };
  assert.equal(defineRuntime({ id: "custom", brand, session: startMockSession }).brand, brand);
});

test("theme selection falls back to the default for missing variants", () => {
  const brand = { name: "Custom", icon: "default", icons: { dark: "on-dark" } };
  assert.equal(runtimeBrandIcon(brand, "dark"), "on-dark");
  assert.equal(runtimeBrandIcon(brand, "light"), "default");
  assert.equal(runtimeBrandIcon({ name: "Bare", icon: null }, "dark"), null);
  assert.equal(runtimeBrandIcon({ name: "Light", icon: null, icons: { light: "on-light" } }, "light"), "on-light");
});
