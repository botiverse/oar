import { expect, test } from "vitest";
import { projectVibeModels } from "../../packages/oar/src/runtimes/vibe/list-models.js";

test("projects a session/new answer into model entries", () => {
  const entries = projectVibeModels({
    configOptions: [
      { id: "mode", category: "mode", type: "select", currentValue: "auto-approve", options: [] },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "aimock-model",
        options: [
          { value: "aimock-model", name: "aimock", description: "aimock-model", _meta: { thinking_levels: ["off", "low", "high"] } },
          { value: "mistral-medium-3", name: "Mistral Medium 3", description: "mistral-medium-3" },
          { value: "mistral-code", name: "mistral-code" },
        ],
      },
      { id: "thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "off" }, { value: "low" }, { value: "high" }] },
    ],
  });
  expect(entries).toEqual([
    { id: "aimock-model", displayName: "aimock", default: true, effortLevels: ["off", "low", "high"], defaultEffort: "low" },
    { id: "mistral-medium-3", displayName: "Mistral Medium 3" },
    { id: "mistral-code" },
  ]);
});

test("a build without a model option projects nothing", () => {
  expect(projectVibeModels({ configOptions: [{ id: "mode", category: "mode", currentValue: "ask" }] })).toBeUndefined();
  expect(projectVibeModels(null)).toBeUndefined();
  expect(projectVibeModels({})).toBeUndefined();
});

test("an empty model menu stays an empty catalog", () => {
  expect(projectVibeModels({ configOptions: [{ id: "model", category: "model", currentValue: "", options: [] }] })).toEqual([]);
});
