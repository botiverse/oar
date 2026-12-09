import { expect, test } from "vitest";
import { UnsupportedOptionError } from "../../packages/oar/src/contracts/errors.js";
import { vibeConfigureModel, vibeThinkingLevels } from "../../packages/oar/src/runtimes/vibe/model.js";

/** A `session/new` answer as Vibe 3.2.1 sends it: per-model levels on the model option. */
function newSessionResponse(): Record<string, unknown> {
  return {
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "aimock-model",
        options: [
          { value: "aimock-model", name: "aimock", description: "aimock-model", _meta: { thinking_levels: ["off", "low", "medium", "high", "max"] } },
          { value: "plain-model", name: "plain", description: "plain-model" },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "off",
        options: [{ value: "off", name: "Off" }, { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "max", name: "Max" }],
      },
    ],
  };
}

test("thinking levels come from the model in effect", () => {
  const response = newSessionResponse();
  expect(vibeThinkingLevels(response, "aimock-model")).toEqual(["off", "low", "medium", "high", "max"]);
  // A model that declares no levels falls back to the current thought_level menu.
  expect(vibeThinkingLevels(response, "plain-model")).toEqual(["off", "low", "medium", "high", "max"]);
  expect(vibeThinkingLevels({}, undefined)).toEqual([]);
});

test("a level the model advertises is applied through the thought_level option", async () => {
  const applied: string[] = [];
  const switched = await vibeConfigureModel({
    options: { cwd: "/work", model: "aimock-model", effort: "high" },
    response: newSessionResponse(),
    setModel: async (model) => { applied.push(model); return undefined; },
    setEffort: async (effort) => { applied.push(effort); return {}; },
  });
  expect(applied).toEqual(["aimock-model", "high"]);
  expect(switched).toBeUndefined();
});

test("a level outside the model's menu is refused instead of echoed back", async () => {
  const applied: string[] = [];
  // Vibe accepts ANY thinking value, echoing it and adding it to the model's
  // advertised levels (probed 3.2.1), so the shared echo check cannot catch it.
  await expect(vibeConfigureModel({
    options: { cwd: "/work", model: "aimock-model", effort: "bogus" },
    response: newSessionResponse(),
    setModel: async () => undefined,
    setEffort: async (effort) => { applied.push(effort); return {}; },
  })).rejects.toThrow(UnsupportedOptionError);
  expect(applied).toEqual([]);
});

test("no effort means the model switch is the whole configuration", async () => {
  const applied: string[] = [];
  await vibeConfigureModel({
    options: { cwd: "/work", model: "aimock-model" },
    response: newSessionResponse(),
    setModel: async (model) => { applied.push(model); return undefined; },
    setEffort: async (effort) => { applied.push(effort); return {}; },
  });
  expect(applied).toEqual(["aimock-model"]);
});
