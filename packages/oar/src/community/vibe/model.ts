import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { AcpModelConfiguration } from "../../shared/acp/model-configuration.js";
import { acpReportedModel, acpThoughtLevelOption } from "../../shared/acp/model.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function levels(values: unknown): readonly string[] {
  return Array.isArray(values) ? values.map((level) => text(level)).filter((level): level is string => level !== undefined) : [];
}

/** The choices of the `model` option, each one `{value, name, _meta}`. */
function modelChoices(response: JsonRecord | undefined): readonly JsonRecord[] {
  return asRecordList(asRecordList(response?.configOptions).find((option) => option.id === "model")?.options);
}

/**
 * The thinking levels a model advertises on the `model` option (probed
 * 3.2.1): each choice carries its own `_meta.thinking_levels`, a list of
 * level words. For the models a `config.toml` defines, that list matched the
 * `thought_level` menu Vibe reported after switching to each of them; models
 * that come from Vibe's catalog were not switched to. A choice without the
 * list falls back to that menu, which is the model in effect's own; empty
 * for any other model.
 */
export function vibeThinkingLevels(response: JsonRecord, model: string): readonly string[] {
  const perModel = modelChoices(response).filter((choice) => text(choice.value) === model)
    // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
    .flatMap((choice) => levels(asRecord(choice._meta)?.thinking_levels));
  if (perModel.length > 0) {
    return perModel;
  }
  const inEffect = text(asRecordList(response.configOptions).find((option) => option.id === "model")?.currentValue);
  return inEffect === model ? vibeThoughtLevelMenu(response) : [];
}

/** The `thought_level` option's own menu, which belongs to the model in effect. */
export function vibeThoughtLevelMenu(response: JsonRecord): readonly string[] {
  return asRecordList(acpThoughtLevelOption(response)?.options).map((option) => text(option.value)).filter((level): level is string => level !== undefined);
}

/**
 * Vibe 3.2.1 accepts `session/set_config_option` on `thinking` with a value
 * the model never offered, echoing it back and adding it to the model's menu
 * (probed), so the shared echo check cannot catch an invented level. An
 * effort outside the advertised levels, or one no level is advertised for, is
 * refused with `UnsupportedOptionError`.
 */
function refuseUnlistedEffort(effort: string, menu: readonly string[], model: string | undefined): void {
  if (menu.length === 0) {
    throw new UnsupportedOptionError(
      "effort",
      `model ${JSON.stringify(model ?? "in effect")} advertises no thinking levels, so effort ${JSON.stringify(effort)} cannot be applied`,
    );
  }
  if (!menu.includes(effort)) {
    throw new UnsupportedOptionError(
      "effort",
      `thinking ${JSON.stringify(effort)} is outside the levels ${JSON.stringify([...menu])} that model ${JSON.stringify(model ?? "in effect")} advertises`,
    );
  }
}

/**
 * `model` is a configured model alias, the `model` option's `value` (a
 * display name or a model id is refused by the agent with -32602 `Unknown
 * model: …`); `effort` is the `thinking` option (category `thought_level`).
 *
 * The effort is checked against the target model's advertised levels before
 * anything is switched, then again against the menu the switch answer reports
 * for the model now in effect; each setting is confirmed by its answer.
 */
export const vibeConfigureModel: AcpModelConfiguration = async ({ options, response, setModel, setEffort }) => {
  const target = options.model ?? acpReportedModel(response) ?? undefined;
  if (options.effort !== undefined) {
    refuseUnlistedEffort(options.effort, vibeThinkingLevels(response, target ?? ""), target);
  }
  const applied = options.model === undefined ? undefined : await setModel(options.model);
  const reported = acpReportedModel(applied ?? null);
  if (options.model !== undefined && reported !== options.model) {
    throw new ModelConfirmationError(
      `session/set_config_option left the model at ${reported ?? "an unreported value"} although ${options.model} was requested`,
      { requested: options.model, reported },
    );
  }
  if (options.effort !== undefined) {
    // A switch answer carries the full option list with the new model's own menu.
    if (applied !== undefined && acpThoughtLevelOption(applied) !== null) {
      refuseUnlistedEffort(options.effort, vibeThoughtLevelMenu(applied), options.model);
    }
    await setEffort(options.effort, applied);
  }
  return applied;
};
