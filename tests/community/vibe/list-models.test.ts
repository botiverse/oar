import { expect, test } from "vitest";
import { projectVibeModels } from "../../../packages/oar/src/community/vibe/list-models.js";

/** Three models with narrowed thinking levels, as a `session/new` answer lists them (vibe-acp 3.2.1). */
const threeModels = {
  configOptions: [
    { id: "mode", category: "mode", type: "select", currentValue: "auto-approve", options: [] },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "model-a",
      options: [
        { value: "model-a", name: "A Big", description: "aimock/a-big", _meta: { thinking_levels: ["off", "low", "high"] } },
        { value: "model-b", name: "B Small", description: "aimock/b-small", _meta: { thinking_levels: ["minimal", "xhigh"] } },
        { value: "model-c", name: "model-c", description: "aimock/c-plain", _meta: { thinking_levels: ["off"] } },
      ],
    },
    { id: "thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "off" }, { value: "low" }, { value: "high" }] },
  ],
};

test("every model entry carries its own effort levels; only the model in effect is the default", () => {
  expect(projectVibeModels(threeModels)).toEqual([
    { id: "model-a", displayName: "A Big", default: true, effortLevels: ["off", "low", "high"], defaultEffort: "low" },
    { id: "model-b", displayName: "B Small", effortLevels: ["minimal", "xhigh"] },
    { id: "model-c", effortLevels: ["off"] },
  ]);
});

test("a model in effect without _meta takes its levels from the thought_level option; another such model reports none", () => {
  expect(projectVibeModels({
    configOptions: [
      { id: "model", category: "model", currentValue: "aimock-model", options: [{ value: "aimock-model", name: "aimock" }, { value: "other", name: "Other" }] },
      { id: "thinking", category: "thought_level", currentValue: "off", options: [{ value: "off" }, { value: "low" }] },
    ],
  })).toEqual([
    { id: "aimock-model", displayName: "aimock", default: true, effortLevels: ["off", "low"], defaultEffort: "off" },
    { id: "other", displayName: "Other" },
  ]);
});

test("a default effort outside the model's levels is not reported as one", () => {
  const listed = projectVibeModels({
    configOptions: [
      { id: "model", category: "model", currentValue: "model-a", options: [{ value: "model-a", _meta: { thinking_levels: ["off", "low"] } }] },
      { id: "thinking", category: "thought_level", currentValue: "banana", options: [{ value: "off" }, { value: "low" }] },
    ],
  });
  expect(listed).toEqual([{ id: "model-a", default: true, effortLevels: ["off", "low"] }]);
});

test("a build without a model option projects nothing", () => {
  expect(projectVibeModels({ configOptions: [{ id: "mode", category: "mode", currentValue: "ask" }] })).toBeUndefined();
  expect(projectVibeModels(null)).toBeUndefined();
  expect(projectVibeModels({})).toBeUndefined();
});

test("an empty model menu stays an empty catalog", () => {
  expect(projectVibeModels({ configOptions: [{ id: "model", category: "model", currentValue: "", options: [] }] })).toEqual([]);
});
