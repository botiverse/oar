import { RequestError } from "@agentclientprotocol/sdk";
import type { AccountUsageReadOptions } from "../../contracts/account-usage.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { asRecord, asRecordList } from "../../shared/json.js";
import { kiroUsage, type KiroUsage } from "./credits.js";
import { kiroQuery } from "./acp-query.js";

export function kiroModels(payload: unknown): ModelEntry[] {
  const config = asRecordList(asRecord(payload)?.configOptions);
  const menu = config.find(row => row.id === "model");
  const currentEffort = config.find(row => row.category === "thought_level")?.currentValue;
  const models: ModelEntry[] = [];
  for (const choice of asRecordList(menu?.options)) {
    const id = choice.value;
    if (typeof id !== "string" || id.trim() === "") { continue; }
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Native ACP extension metadata.
    const meta = asRecord(asRecord(choice._meta)?.kiro);
    const levels = Array.isArray(meta?.effortLevels)
      ? meta.effortLevels.filter((level): level is string => typeof level === "string") : [];
    // A model switch can keep the previous effort even when the model's
    // advertised default differs. Only the active choice has a live readback.
    const current = id === menu?.currentValue;
    const effort = current ? currentEffort : meta?.defaultEffortLevel;
    models.push({
      id,
      ...(current ? { default: true as const } : {}),
      ...(typeof choice.name === "string" && choice.name !== id ? { displayName: choice.name } : {}),
      ...(levels.length > 0 ? { effortLevels: levels } : {}),
      ...(typeof effort === "string" && levels.includes(effort) ? { defaultEffort: effort } : {}),
    });
  }
  return models;
}

export const kiroListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") { return { kind: "unsupported", reason: "Kiro requires kiro-cli" }; }
  try {
    const models = kiroModels(await kiroQuery(installation.command, "models", options));
    return models.length === 0 ? { kind: "unsupported", reason: "No Kiro model menu" } : { kind: "ok", models };
  } catch (error) {
    if (error instanceof RequestError && error.code === -32_000) { return { kind: "unauthenticated" }; }
    throw new Error("Failed to list Kiro models", { cause: error });
  }
};

export async function kiroAccountUsage(installation: AvailableInstallation, options: AccountUsageReadOptions = {}): Promise<KiroUsage> {
  if (installation.via !== "executable") { return { kind: "unsupported", reason: "unsupported_installation" }; }
  try {
    return kiroUsage(await kiroQuery(installation.command, "usage", options));
  } catch (error) {
    if (error instanceof RequestError && error.code === -32_000) { return { kind: "reauth_required", reason: "not_authenticated" }; }
    if (error instanceof RequestError && error.code === -32_601) { return { kind: "unsupported", reason: "endpoint_unavailable" }; }
    throw new Error("Failed to read Kiro account usage", { cause: error });
  }
}
