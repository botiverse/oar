/* oxlint-disable import/max-dependencies, typescript/promise-function-async -- Model listing wires ACP session probing, shared deadlines and auth status fallback; deadline callbacks return native SDK promises. */
import {
  client as createClient,
  methods,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { startAcpProcess, withAcpDeadline } from "../../shared/acp/process.js";
import { hasAcpCapability } from "../../shared/acp/profile.js";
import { remainingMs } from "../../shared/deadline.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline, type OwnQueryProcess } from "../../shared/executable/query.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { vibeAcpArgs } from "./session.js";
import { vibeThinkingLevels } from "./model.js";

const LISTING = "Mistral Vibe model listing";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Project a `session/new` answer's `model` config option into catalog
 * entries. Every choice carries its own `_meta.thinking_levels` (probed
 * 3.2.1), so each entry reports its own effort levels; the model in effect
 * is the default entry, with the `thought_level` option's current value as
 * its default effort.
 */
export function projectVibeModels(response: unknown): ModelEntry[] | undefined {
  const root = asRecord(response);
  const modelOption = asRecordList(root?.configOptions).find((option) => option.id === "model");
  if (modelOption === undefined) {
    return undefined;
  }
  const current = text(modelOption.currentValue);
  const inEffect = text(asRecordList(root?.configOptions).find((option) => option.category === "thought_level")?.currentValue);
  const entries: ModelEntry[] = [];
  for (const model of asRecordList(modelOption.options)) {
    const id = text(model.value);
    if (id === undefined) {
      continue;
    }
    const displayName = text(model.name);
    const effortLevels = vibeThinkingLevels(root ?? {}, id);
    const defaultEffort = id === current ? inEffect : undefined;
    entries.push({
      id,
      ...(displayName === undefined || displayName === id ? {} : { displayName }),
      ...(id === current ? { default: true as const } : {}),
      ...(effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort !== undefined && effortLevels.includes(defaultEffort) ? { defaultEffort } : {}),
    });
  }
  return entries;
}

async function readNewSession(
  command: string,
  cwd: string,
  deadline: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  own: OwnQueryProcess,
): Promise<JsonRecord> {
  const runtime = own(startAcpProcess(command, vibeAcpArgs(), createClient({ name: "oar" }), { cwd, env }));
  const initialize = methods.agent.initialize;
  const initialized = asRecord(await withAcpDeadline(
    runtime,
    initialize,
    remainingMs(deadline, LISTING),
    (requestOptions) => runtime.connection.agent.request(initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "oar", version: "0.0.0" },
    }, requestOptions),
  ));
  signal.throwIfAborted();
  const newSession = methods.agent.session.new;
  const response = await withAcpDeadline(
    runtime,
    newSession,
    remainingMs(deadline, LISTING),
    (requestOptions) => runtime.connection.agent.request<JsonRecord>(
      newSession,
      { cwd, mcpServers: [] },
      requestOptions,
    ),
  );
  signal.throwIfAborted();
  // An unprompted session is not listed (probed 3.2.1), so this delete only
  // matters if a build starts saving the session at creation.
  const capabilities = asRecord(asRecord(initialized?.agentCapabilities)?.sessionCapabilities);
  const cleanupMethod = hasAcpCapability(capabilities?.delete)
    ? methods.agent.session.delete
    : (hasAcpCapability(capabilities?.close) ? methods.agent.session.close : undefined);
  const cleanupMs = Math.min(2000, Math.max(0, deadline - Date.now()));
  if (typeof response.sessionId === "string" && cleanupMethod !== undefined && cleanupMs > 0) {
    await withAcpDeadline(
      runtime,
      cleanupMethod,
      cleanupMs,
      (requestOptions) => runtime.connection.agent.request(cleanupMethod, { sessionId: String(response.sessionId) }, requestOptions),
    ).catch(() => {});
  }
  return asRecord(response) ?? {};
}

export const vibeListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "Mistral Vibe model listing requires the vibe-acp executable" };
  }
  try {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    return await withQueryDeadline(LISTING, timeoutMs, async (signal, own) => {
      const response = await readNewSession(
        installation.command,
        listingCwd(options),
        deadline,
        signal,
        sessionEnvironment(options.env),
        own,
      );
      const models = projectVibeModels(response);
      if (models === undefined) {
        return { kind: "unsupported", reason: "this Mistral Vibe build answers no model config option on session/new" };
      }
      return { kind: "ok", models };
    });
  } catch (error) {
    if (error instanceof RequestError && (error.code === -32_000 || /missing api key|invalid api key|credential was rejected/iu.test(error.message))) {
      return { kind: "unauthenticated", detail: error.message };
    }
    throw new Error(
      error instanceof Error ? `Failed to list Mistral Vibe models: ${error.message}` : "Failed to list Mistral Vibe models",
      { cause: error },
    );
  }
};
