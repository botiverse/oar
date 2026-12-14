import { withQueryDeadline } from "../../shared/executable/query.js";
import type { ListModelsOptions, ModelEntry, ModelLister, ModelOptionDetail } from "../../contracts/list-models.js";
import { asRecord, asRecordList } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { startAppServerClient } from "./app-server-client.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionDetail(id: string, name: unknown, description: unknown): ModelOptionDetail {
  const displayName = text(name);
  return {
    id,
    ...(displayName === undefined ? {} : { displayName }),
    ...(typeof description === "string" && description.trim() !== "" ? { description } : {}),
  };
}

function projectEfforts(payload: unknown): Pick<ModelEntry, "effortLevels" | "effortDetails"> {
  if (!Array.isArray(payload)) { return {}; }
  const details = asRecordList(payload).flatMap((level) => {
    const id = text(level.reasoningEffort);
    if (id === undefined) { return []; }
    return [optionDetail(id, level.displayName, level.description)];
  });
  const effortLevels = details.map((detail) => detail.id);
  return details.some((detail) => detail.displayName !== undefined || detail.description !== undefined)
    ? { effortLevels, effortDetails: details }
    : { effortLevels };
}

function projectServiceTierDetails(payload: unknown): ModelEntry["serviceTierDetails"] {
  if (!Array.isArray(payload)) { return undefined; }
  const seen = new Set<string>();
  return asRecordList(payload).flatMap((tier) => {
    const id = text(tier.id);
    if (id === undefined || seen.has(id)) { return []; }
    seen.add(id);
    return [optionDetail(id, tier.name, text(tier.description))];
  });
}

/** `model/list` is the native picker, including service tiers; `debug models` is not. */
export function projectCodexModels(payload: unknown): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const model of asRecordList(asRecord(payload)?.data)) {
    const id = text(model.model);
    if (id === undefined || model.hidden === true) { continue; }
    const displayName = text(model.displayName);
    const defaultEffort = text(model.defaultReasoningEffort);
    // Keep native ids verbatim, never rename priority to the CLI's fast alias.
    const serviceTierDetails = projectServiceTierDetails(model.serviceTiers);
    const serviceTiers = serviceTierDetails?.map((tier) => tier.id);
    const defaultServiceTier = text(model.defaultServiceTier);
    entries.push({
      id,
      ...(displayName === undefined ? {} : { displayName }),
      ...projectEfforts(model.supportedReasoningEfforts),
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(serviceTiers === undefined ? {} : { serviceTiers }),
      ...(serviceTierDetails === undefined ? {} : { serviceTierDetails }),
      ...(defaultServiceTier === undefined ? {} : { defaultServiceTier }),
      ...(model.isDefault === true ? { default: true as const } : {}),
    });
  }
  return entries;
}

/**
 * The model a session with no `model` runs on (#347): the one codex's own
 * configuration sets (`config/read`, user and project config for the
 * listing's cwd) when it is listed, else the catalog's `isDefault`. A
 * configured model that is not listed marks nothing.
 */
export function codexDefaultModel(models: readonly ModelEntry[], configured: string | undefined): ModelEntry[] {
  if (configured === undefined) {
    return [...models];
  }
  const listed = models.some((model) => model.id === configured);
  return models.map((model) => {
    const { default: _catalog, ...rest } = model;
    return listed && model.id === configured ? { ...rest, default: true as const } : rest;
  });
}

/**
 * The reasoning effort a session with no `effort` runs at: codex's own
 * configuration (`config/read`'s `model_reasoning_effort`) overrides each
 * model's catalog `defaultReasoningEffort` when supported by that model's
 * `effortLevels`, and clears `defaultEffort` when unsupported. When unset,
 * each model keeps its catalog `defaultEffort`.
 */
export function codexDefaultEffort(models: readonly ModelEntry[], configured: string | undefined): ModelEntry[] {
  if (configured === undefined) {
    return [...models];
  }
  return models.map((model) => {
    const { defaultEffort: _catalog, ...rest } = model;
    return model.effortLevels?.includes(configured) === true ? { ...rest, defaultEffort: configured } : rest;
  });
}

const STATE_LOCATIONS: ReadonlySet<string> = new Set(["CODEX_HOME", "HOME", "USERPROFILE"]);

/**
 * A listing that names no cwd and moves no Codex state reads only the person's own home, which
 * nobody removes after it returns: its app-server may finish stopping after the answer
 * (Windows: 1.56 s to 0.22 s, experiments/windows-query-cleanup). A cwd or a home the
 * caller passes may be deleted next, so those listings return only once the tree has stopped.
 * Only the call's own overlay is read: a temporary home inherited from the host is not seen,
 * so such a host passes it (or a cwd) to get the joined stop.
 */
export function codexListingCleanup(options: ListModelsOptions, platform: NodeJS.Platform = process.platform): "joined" | "background" {
  if (options.cwd !== undefined) { return "joined"; }
  const names = Object.keys(options.env ?? {}).map((name) => (platform === "win32" ? name.toUpperCase() : name));
  return names.some((name) => STATE_LOCATIONS.has(name)) ? "joined" : "background";
}

export const codexListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "codex model listing requires the codex executable" };
  }
  // Started where a session's app-server starts (the host's cwd, which also
  // resolves a relative CODEX_HOME); the project is the `config/read` cwd, as
  // it is the thread's cwd in a session.
  const cwd = listingCwd(options);
  const timeoutMs = options.timeoutMs ?? 15_000;
  try {
    return await withQueryDeadline("Codex model listing", timeoutMs, async (_signal, own) => {
      const client = own(startAppServerClient(installation.command, options.env, {}, undefined, { shutdown: "stdin" }));
      await client.spawned;
      client.handle({ onNotification: () => {}, onServerRequest: () => {} });
      await client.request("initialize", { clientInfo: { name: "oar-models", version: "0" }, capabilities: { experimentalApi: true } });
      client.notify("initialized", {});
      const models: ModelEntry[] = [];
      const cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await client.request("model/list", cursor === null ? {} : { cursor });
        if (!Array.isArray(page.data)) { throw new TypeError("codex model/list returned no data array"); }
        models.push(...projectCodexModels(page));
        cursor = text(page.nextCursor) ?? null;
        if (cursor !== null && cursors.has(cursor)) { throw new Error("codex model/list repeated a pagination cursor"); }
        if (cursor !== null) { cursors.add(cursor); }
      } while (cursor !== null);
      const effective = await client.request("config/read", { cwd, includeLayers: false });
      const config = asRecord(effective.config);
      return {
        kind: "ok",
        models: codexDefaultEffort(
          codexDefaultModel(models, text(config?.model)),
          text(config?.model_reasoning_effort),
        ),
      };
    }, undefined, undefined, codexListingCleanup(options));
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "TimeoutError" ? `Failed to list Codex models: timed out after ${String(timeoutMs)} ms` : "Failed to list Codex models", { cause: error });
  }
};
