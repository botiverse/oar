import { expect, test } from "vitest";
import { UnsupportedOptionError } from "../../../packages/oar/src/contracts/errors.js";
import { ModelConfirmationError } from "../../../packages/oar/src/contracts/model-confirmation-error.js";
import type { SessionOptions } from "../../../packages/oar/src/contracts/session.js";
import type { JsonRecord } from "../../../packages/oar/src/shared/json.js";
import { vibeConfigureModel, vibeThinkingLevels } from "../../../packages/oar/src/community/vibe/model.js";

const LEVELS_A: readonly string[] = ["off", "low", "high"];
const LEVELS_B: readonly string[] = ["minimal", "xhigh"];

/** A `model` choice as vibe-acp 3.2.1 sends it: its alias, and its own levels under `_meta`. */
function choice(value: string, levels?: readonly string[]): JsonRecord {
  return { value, name: value.toUpperCase(), description: `aimock/${value}`, ...(levels === undefined ? {} : { _meta: { thinking_levels: levels } }) };
}

/** The `model` and `thinking` options of a handshake answer: three models configured with narrowed levels. */
function configOptions(current: string, thinking: readonly string[], currentEffort: string): readonly JsonRecord[] {
  return [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: [choice("model-a", LEVELS_A), choice("model-b", LEVELS_B), choice("model-c", ["off"]), choice("plain-model")] },
    { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: currentEffort, options: thinking.map((level) => ({ value: level, name: level })) },
  ];
}

const newSession = (): JsonRecord => ({ configOptions: configOptions("model-a", LEVELS_A, "low") });

/** The answer of a switch to `model`, whose `thinking` menu is that model's. */
const switchAnswer = (model: string, thinking: readonly string[], effort: string): JsonRecord => ({ configOptions: configOptions(model, thinking, effort) });

/** `vibeConfigureModel` over spies that record the wire order; `answer` is what a switch answers. */
function harness(answer?: (model: string) => JsonRecord | undefined): {
  readonly calls: string[];
  readonly run: (options: SessionOptions) => Promise<JsonRecord | undefined>;
} {
  const calls: string[] = [];
  return {
    calls,
    run: (options) => vibeConfigureModel({
      options,
      response: newSession(),
      setModel: async (model) => { calls.push(`model:${model}`); return answer?.(model); },
      setEffort: async (effort, response) => { calls.push(`effort:${effort}@${response === undefined ? "new" : "switch"}`); return {}; },
    }),
  };
}

test("every model's levels are read from its own _meta.thinking_levels, current or not", () => {
  const response = newSession();
  expect(vibeThinkingLevels(response, "model-a")).toEqual(LEVELS_A);
  expect(vibeThinkingLevels(response, "model-b")).toEqual(LEVELS_B);
  expect(vibeThinkingLevels(response, "model-c")).toEqual(["off"]);
  // No _meta on the model in effect: its thought_level menu is the same information.
  expect(vibeThinkingLevels({ configOptions: configOptions("plain-model", ["off", "low"], "off") }, "plain-model")).toEqual(["off", "low"]);
  // No _meta on another model: nothing is known about it, and another model's menu is not borrowed.
  expect(vibeThinkingLevels(response, "plain-model")).toEqual([]);
  expect(vibeThinkingLevels(response, "not-a-model")).toEqual([]);
  expect(vibeThinkingLevels({}, "model-a")).toEqual([]);
});

test("a level the target model advertises is applied after the switch, with the switch answer for its menu", async () => {
  const { calls, run } = harness((model) => switchAnswer(model, model === "model-b" ? LEVELS_B : LEVELS_A, model === "model-b" ? "xhigh" : "low"));
  expect(await run({ cwd: "/work", model: "model-b", effort: "minimal" })).toEqual(switchAnswer("model-b", LEVELS_B, "xhigh"));
  expect(calls).toEqual(["model:model-b", "effort:minimal@switch"]);
});

test("a level outside the target model's menu is refused before any switch", async () => {
  // `high` is the current model's level: the menu a reader of the model in effect falls back to.
  const { calls, run } = harness();
  await expect(run({ cwd: "/work", model: "model-b", effort: "high" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: 'thinking "high" is outside the levels ["minimal","xhigh"] that model "model-b" advertises' });
  await expect(run({ cwd: "/work", model: "model-a", effort: "xhigh" })).rejects.toThrow(UnsupportedOptionError);
  // Without a model the check is against the model in effect, which the message names.
  await expect(run({ cwd: "/work", effort: "banana" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: 'thinking "banana" is outside the levels ["off","low","high"] that model "model-a" advertises' });
  expect(calls).toEqual([]);
});

test("an effort is refused when no thinking level is advertised for the model", async () => {
  const { calls, run } = harness();
  await expect(run({ cwd: "/work", model: "plain-model", effort: "low" }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: 'model "plain-model" advertises no thinking levels, so effort "low" cannot be applied' });
  const empty = { configOptions: [{ id: "model", category: "model", currentValue: "model-a", options: [choice("model-a")] }, { id: "thinking", category: "thought_level", currentValue: "", options: [] }] };
  await expect(vibeConfigureModel({ options: { cwd: "/work", effort: "low" }, response: empty, setModel: async () => undefined, setEffort: async () => ({}) }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: 'model "model-a" advertises no thinking levels, so effort "low" cannot be applied' });
  // Nothing advertised and nothing in effect either.
  await expect(vibeConfigureModel({ options: { cwd: "/work", effort: "low" }, response: {}, setModel: async () => undefined, setEffort: async () => ({}) }))
    .rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort", message: 'model "in effect" advertises no thinking levels, so effort "low" cannot be applied' });
  expect(calls).toEqual([]);
});

test("a switch answer whose menu lacks the effort refuses it before the effort is sent", async () => {
  // The advertised list and the menu in effect disagree: a catalog model's list was never switched to.
  const { calls, run } = harness((model) => switchAnswer(model, ["off"], "off"));
  await expect(run({ cwd: "/work", model: "model-b", effort: "minimal" })).rejects.toMatchObject({ name: "UnsupportedOptionError", option: "effort" });
  expect(calls).toEqual(["model:model-b"]);
});

test("a model the switch does not report is a ModelConfirmationError", async () => {
  const { calls, run } = harness(() => switchAnswer("model-a", LEVELS_A, "low"));
  const stale = run({ cwd: "/work", model: "model-b" });
  await expect(stale).rejects.toBeInstanceOf(ModelConfirmationError);
  await expect(stale).rejects.toMatchObject({ requested: "model-b", reported: "model-a" });
  await expect(run({ cwd: "/work", model: "model-c" })).rejects.toMatchObject({ name: "ModelConfirmationError", requested: "model-c", reported: "model-a" });
  expect(calls).toEqual(["model:model-b", "model:model-c"]);
});

test("a switch that answers nothing cannot confirm the model", async () => {
  const { calls, run } = harness();
  await expect(run({ cwd: "/work", model: "model-a" })).rejects.toMatchObject({ name: "ModelConfirmationError", requested: "model-a", reported: null });
  expect(calls).toEqual(["model:model-a"]);
});

test("no effort means the model switch is the whole configuration", async () => {
  const { calls, run } = harness((model) => switchAnswer(model, LEVELS_A, "low"));
  await run({ cwd: "/work", model: "model-a" });
  expect(calls).toEqual(["model:model-a"]);
});
