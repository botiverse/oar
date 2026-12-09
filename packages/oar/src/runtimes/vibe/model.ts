import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { AcpModelConfiguration } from "../../shared/acp/model-configuration.js";
import { acpThoughtLevelOption } from "../../shared/acp/model.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The thinking levels the model in effect advertises. A `session/new` answer
 * lists them per model on the `model` option (`_meta.thinking_levels`, probed
 * 3.2.1), and the `thought_level` option repeats the current model's menu;
 * a switch answer carries the same pair for the new model.
 */
export function vibeThinkingLevels(response: JsonRecord, model: string | undefined): readonly string[] {
  const modelOption = asRecordList(response.configOptions).find((option) => option.id === "model");
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
  const listed = asRecordList(modelOption?.options).map((option) => ({ id: text(option.value), levels: option._meta }));
  const selected = (model === undefined ? undefined : listed.find((entry) => entry.id === model)) ?? listed.find((entry) => entry.id === text(modelOption?.currentValue));
  const perModel = asRecordList(asRecord(selected?.levels)?.thinking_levels).map((level) => text(level)).filter((level): level is string => level !== undefined);
  if (perModel.length > 0) {
    return perModel;
  }
  return asRecordList(acpThoughtLevelOption(response)?.options)
    .map((option) => text(option.value))
    .filter((level): level is string => level !== undefined);
}

/**
 * Vibe accepts `session/set_config_option` on `thinking` with ANY value,
 * echoing it back and even adding it to the model's advertised levels
 * (probed 3.2.1), so the shared echo check cannot catch a level Vibe never
 * offered. Choosing the model first, then refusing a level outside that
 * model's menu, keeps a session from running at a level the agent invented.
 */
export const vibeConfigureModel: AcpModelConfiguration = async ({ options, response, setModel, setEffort }) => {
  const modelResponse = options.model === undefined ? undefined : await setModel(options.model);
  if (options.effort === undefined) {
    return modelResponse;
  }
  const menu = vibeThinkingLevels(modelResponse ?? response, options.model);
  if (menu.length > 0 && !menu.includes(options.effort)) {
    throw new UnsupportedOptionError(
      "effort",
      `thinking ${JSON.stringify(options.effort)} is outside the levels ${JSON.stringify([...menu])} that model ${JSON.stringify(options.model ?? "in effect")} advertises`,
    );
  }
  await setEffort(options.effort, modelResponse);
  return modelResponse;
};
