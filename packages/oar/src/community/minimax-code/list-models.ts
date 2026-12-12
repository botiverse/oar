/* oxlint-disable typescript/promise-function-async -- Deadline callbacks return the SDK's native promises. */
import {
  client as createClient,
  methods,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { acpThoughtLevelOption } from "../../shared/acp/model.js";
import { startAcpProcess, withAcpDeadline } from "../../shared/acp/process.js";
import { hasAcpCapability } from "../../shared/acp/profile.js";
import { remainingMs } from "../../shared/deadline.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { withQueryDeadline, type OwnQueryProcess } from "../../shared/executable/query.js";
import { asRecord, asRecordList, type JsonRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";

const LISTING = "MiniMax Code model listing";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function words(values: unknown): string[] {
  return Array.isArray(values) ? values.map((value) => text(value)).filter((value): value is string => value !== undefined) : [];
}

/** A `model` choice's `_meta["minimax-code/model"].thinking`, where mcode 0.8.8 puts each model's own effort menu. */
function thinkingOf(choice: JsonRecord): JsonRecord | null {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- `_meta` is the ACP extension envelope.
  return asRecord(asRecord(asRecord(choice._meta)?.["minimax-code/model"])?.thinking);
}

/**
 * Project a `session/new` answer's `model` config option into catalog entries
 * (mcode 0.8.8). Ids are kept whole, variant suffix included
 * (`minimax/MiniMax-M3#thinking`): that is what `session/set_model` takes.
 *
 * Each choice carries its own effort menu and default under
 * `_meta["minimax-code/model"].thinking`. Only the model in effect may fall
 * back to the session's `thought_level` option, which belongs to that model; a
 * model without its own menu otherwise lists no effort levels. `default` stays
 * a level: on resume it resets an effort the session stored, where leaving
 * the effort out keeps it (probed with mcode 0.8.8).
 */
export function projectMiniMaxCodeModels(response: unknown): ModelEntry[] | undefined {
  const root = asRecord(response);
  const modelOption = asRecordList(root?.configOptions).find((option) => option.id === "model");
  if (modelOption === undefined) {
    return undefined;
  }
  const current = text(modelOption.currentValue);
  const thoughtLevel = acpThoughtLevelOption(root ?? {});
  const entries: ModelEntry[] = [];
  for (const choice of asRecordList(modelOption.options)) {
    const id = text(choice.value);
    if (id === undefined) {
      continue;
    }
    const displayName = text(choice.name);
    const thinking = thinkingOf(choice);
    const own = words(thinking?.effortOptions);
    const inEffect = id === current;
    const effortLevels = own.length > 0 || !inEffect
      ? own
      : asRecordList(thoughtLevel?.options).map((option) => text(option.value)).filter((level): level is string => level !== undefined);
    const defaultEffort = text(thinking?.defaultEffort) ?? (inEffect ? text(thoughtLevel?.currentValue) : undefined);
    entries.push({
      id,
      ...(displayName === undefined || displayName === id ? {} : { displayName }),
      ...(inEffect ? { default: true as const } : {}),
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
  const runtime = own(startAcpProcess(command, ["acp"], createClient({ name: "oar" }), { cwd, env }));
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
  // mcode 0.8.8 does not list a session nothing was prompted in (probed with
  // `session/list`); `session/close` ends it all the same, in case a build
  // starts saving sessions at creation.
  const capabilities = asRecord(asRecord(initialized?.agentCapabilities)?.sessionCapabilities);
  const close = methods.agent.session.close;
  const cleanupMs = Math.min(2000, Math.max(0, deadline - Date.now()));
  if (typeof response.sessionId === "string" && hasAcpCapability(capabilities?.close) && cleanupMs > 0) {
    await withAcpDeadline(
      runtime,
      close,
      cleanupMs,
      (requestOptions) => runtime.connection.agent.request(close, { sessionId: String(response.sessionId) }, requestOptions),
    ).catch(() => {});
  }
  return asRecord(response) ?? {};
}

/**
 * MiniMax Code has no model catalog call, so the lister opens a session it
 * never prompts and reads the `model` config option `session/new` answers
 * with. Without a sign-in `session/new` answers `-32000 Authentication
 * required` (mcode 0.8.8).
 */
export const miniMaxCodeListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "MiniMax Code model listing requires the mcode executable" };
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
      const models = projectMiniMaxCodeModels(response);
      if (models === undefined) {
        return { kind: "unsupported", reason: "this MiniMax Code build answers no model config option on session/new" };
      }
      return { kind: "ok", models };
    });
  } catch (error) {
    if (error instanceof RequestError && (error.code === -32_000 || /authentication required/iu.test(error.message))) {
      return { kind: "unauthenticated", detail: error.message };
    }
    throw new Error(
      error instanceof Error ? `Failed to list MiniMax Code models: ${error.message}` : "Failed to list MiniMax Code models",
      { cause: error },
    );
  }
};
