import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { effortLevelsOf } from "../../shared/effort-levels.js";
import { withQueryDeadline } from "../../shared/executable/query.js";
import { asRecord, asRecordList } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { initializeMspClient, startMspClient } from "./msp-client.js";

const MODELS_TIMEOUT_MS = 15_000;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Extract effort levels from MSP `ModelCatalogEntry.variants` (`ReasoningEffort[] | "unknown"`). */
function projectMuseEffortLevels(variants: unknown, described: unknown): readonly string[] | undefined {
  if (Array.isArray(variants)) {
    return effortLevelsOf(variants);
  }
  if (variants === "unknown") {
    return undefined;
  }
  if (Array.isArray(described)) {
    return effortLevelsOf(asRecordList(described).map((item) => item.tier ?? item.effort ?? item.level ?? item.id));
  }
  return undefined;
}

/** Project MSP `model/list` (`ModelListResult`) into OAR `ModelEntry[]`. */
export function projectMuseModels(payload: unknown): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const model of asRecordList(asRecord(payload)?.models)) {
    const id = text(model.modelId);
    if (id === undefined) { continue; }
    const displayName = text(model.displayLabel);
    const effortLevels = projectMuseEffortLevels(model.variants, model.reasoningEffortVariants);
    const defaultEffort = text(model.defaultReasoningEffort);
    entries.push({
      id,
      ...(displayName === undefined ? {} : { displayName }),
      ...(effortLevels === undefined ? {} : { effortLevels }),
      ...(model.variants === "unknown" && effortLevels === undefined ? { effortUnavailableReason: "Muse model catalog reported unknown reasoning effort variants" } : {}),
      ...(defaultEffort !== undefined && (effortLevels === undefined || effortLevels.includes(defaultEffort)) ? { defaultEffort } : {}),
      ...(model.isDefault === true ? { default: true as const } : {}),
    });
  }
  return entries;
}

export const museListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "muse model listing requires the muse executable" };
  }
  const cwd = listingCwd(options);
  const timeoutMs = options.timeoutMs ?? MODELS_TIMEOUT_MS;
  try {
    return await withQueryDeadline("Muse model listing", timeoutMs, async (_signal, own) => {
      const client = own(startMspClient(installation.command, options.env, cwd, {
        inheritStderr: false,
        killTree: true,
        shutdown: "stdin",
        serveArgs: ["--provider", "meta", "--disable-sandbox"],
      }));
      await client.spawned;
      client.handle({ onNotification: () => {}, onServerRequest: () => {} });
      await initializeMspClient(client, "oar_models", true);
      const reply = await client.request("model/list");
      if (!Array.isArray(reply.models)) {
        throw new TypeError("muse model/list returned no models array");
      }
      return { kind: "ok", models: projectMuseModels(reply) };
    });
  } catch (error) {
    throw new Error(
      error instanceof DOMException && error.name === "TimeoutError"
        ? `Failed to list Muse models: timed out after ${String(timeoutMs)} ms`
        : "Failed to list Muse models",
      { cause: error },
    );
  }
};
