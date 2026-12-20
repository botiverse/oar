import { withQueryDeadline } from "../../shared/executable/query.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { randomUUID } from "node:crypto";
import type { ModelEntry, ModelLister } from "../../contracts/list-models.js";
import { effortLevelsOf } from "../../shared/effort-levels.js";
import { spawnLineProcess } from "../../shared/executable/index.js";
import { asRecord, asRecordList, parseJson, type JsonRecord } from "../../shared/json.js";
import { listingCwd } from "../../shared/listing-cwd.js";
import { claudeEnv } from "./environment.js";
import { coalesceQuery, queryFlightKey } from "../../shared/query-flight.js";

type ReadOutcome =
  | { readonly kind: "ok"; readonly payload: unknown }
  | { readonly kind: "unauthenticated"; readonly detail: string }
  | { readonly kind: "error"; readonly detail: string };

function text(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Project the `list_models` control response. `value` is the selector the
 * session accepts (an alias such as `sonnet` or a concrete ID); `resolvedModel`
 * is what that alias means today. A `disabled` entry is still listed because
 * claude shows it, with its description as the reason. Version gates arrive
 * this way: claude 2.1.283 disables server rows its catalog does not know
 * ("Update Claude Code to use this model"); 2.1.319 also checks a row's
 * minimum claude version against its own (docs/runtimes/claude.md).
 */
export function projectClaudeModels(payload: unknown): ModelEntry[] {
  const models = asRecordList(asRecord(payload)?.models);
  const entries: ModelEntry[] = [];
  for (const model of models) {
    const id = text(model.value);
    if (id === undefined) {
      continue;
    }
    const resolvedId = text(model.resolvedModel);
    const displayName = text(model.displayName);
    const effortLevels = effortLevelsOf(model.supportedEffortLevels);
    const reason = text(model.description) ?? "disabled by claude";
    entries.push({
      id,
      ...(resolvedId === undefined ? {} : { resolvedId }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(effortLevels === undefined ? {} : { effortLevels }),
      ...(model.supportsFastMode === true ? { serviceTiers: ["fast"] } : {}),
      ...(model.disabled === true ? { disabled: { reason } } : {}),
    });
  }
  return entries;
}

function controlError(inner: JsonRecord): string {
  return text(inner.error) ?? text(inner.message) ?? "claude rejected the list_models control request";
}

/**
 * Claude answers `list_models` on the stream-json control channel before any
 * turn runs, so this costs no tokens. `--verbose` is mandatory for stream-json
 * output in print mode. Matching is by `request_id`; other control traffic
 * (for example hooks or permission prompts) is ignored.
 *
 * The listing runs with hooks and MCP servers switched off
 * (`--settings '{"disableAllHooks":true}' --strict-mcp-config --mcp-config
 * '{"mcpServers":{}}'`): without those flags a plain `claude -p` starts the
 * user's SessionStart hooks and every configured MCP server, then kills them
 * (claude 2.1.x, measured: a SessionStart hook in the listing cwd's
 * `.claude/settings.json` fires on each listing; with the flags it does not,
 * and the answer is the same models, faster). User settings stay loaded —
 * provider env and apiKeyHelper live there — so authentication is unaffected.
 */
async function readListModels(command: string, cwd: string, timeoutMs: number, env: SessionOptions["env"]): Promise<ReadOutcome> {
  const result = await withQueryDeadline<ReadOutcome>("Claude model listing", timeoutMs, async (_signal, own) => {
    const child = own(spawnLineProcess(command, [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--settings", "{\"disableAllHooks\":true}",
      "--strict-mcp-config",
      "--mcp-config", "{\"mcpServers\":{}}",
    ], { cwd, env: claudeEnv(env), killTree: true, shutdown: "stdin" }));
    const requestId = `oar-list-models-${randomUUID()}`;
    const { promise: answered, resolve } = Promise.withResolvers<JsonRecord | null>();
    child.onLine((line) => {
      const message = asRecord(parseJson(line));
      if (message?.type !== "control_response") {
        return;
      }
      const inner = asRecord(message.response);
      if (inner?.request_id === requestId) {
        resolve(inner);
      }
    });
    child.onExit(() => {
      resolve(null);
    });
    await child.spawned;
    child.write(`${JSON.stringify({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "list_models" },
    })}\n`);
    const inner = await answered;
    if (inner === null) {
      return { kind: "error", detail: "claude exited before answering list_models" };
    }
    if (inner.subtype === "success") {
      return { kind: "ok", payload: inner.response };
    }
    const detail = controlError(inner);
    if (/log(?:ged)? ?in|auth|api key/iu.test(detail)) {
      return { kind: "unauthenticated", detail };
    }
    return { kind: "error", detail };
  });
  return result;
}

async function readOutcome(command: string, cwd: string, timeoutMs: number, env: SessionOptions["env"]): Promise<ReadOutcome> {
  try {
    return await readListModels(command, cwd, timeoutMs, env);
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "TimeoutError" ? "Failed to list Claude models: timed out" : "Failed to list Claude models", { cause: error });
  }
}

export const claudeListModels: ModelLister = async (installation, options = {}) => {
  if (installation.via !== "executable") {
    return { kind: "unsupported", reason: "claude model listing requires the claude executable" };
  }
  const command = installation.command;
  const cwd = listingCwd(options);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const outcome = await coalesceQuery(
    queryFlightKey({ purpose: "claude.listModels", command, version: installation.version, cwd, timeoutMs, env: claudeEnv(options.env) }),
    // oxlint-disable-next-line typescript/require-await -- The shared in-flight promise is returned directly.
    async () => readOutcome(command, cwd, timeoutMs, options.env),
  );
  if (outcome.kind === "ok") {
    return { kind: "ok", models: projectClaudeModels(outcome.payload) };
  }
  if (outcome.kind === "unauthenticated") {
    return { kind: "unauthenticated", detail: outcome.detail };
  }
  throw new Error(`Failed to list Claude models: ${outcome.detail}`);
};
