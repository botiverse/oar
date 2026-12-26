/* oxlint-disable import/max-dependencies -- Opening combines private readbacks, native failures, redaction and the hook deadline. */
import { verifyClaudeModelRequestSetting } from "./options.js";
import type { ClaudeModelRequests } from "./model-requests.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { SessionNotFoundError } from "../../contracts/session-not-found-error.js";
import { sessionCredentialRedactor } from "../../shared/credential-redactor.js";
import { randomUUID } from "node:crypto";
import type { FrameBody, ResponseBody, SessionConfiguration, SessionOptions } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";

import { nativeErrorCause } from "../../shared/native-error.js";
import type { ClaudeProcess } from "./launch.js";
import { claudeControlResponseId, claudeEffortRefusal, claudeSettingsRequest } from "./effort.js";
import { claudeLiveConfigure, ClaudeLiveControlError } from "./live-configure.js";
import { claudeServiceTierRefusal } from "./service-tier.js";
import { claudeUsageBaseline, type ClaudeUsageBaseline } from "./token-usage.js";
import { claudeForkIdRefusal, claudeStatusRequest } from "./fork-identity.js";
import { ClaudeOpenDeadline, claudeOpenLimits, type ClaudeOpenLimits } from "./open-deadline.js";

type Method = "get_settings" | "initialize" | "get_usage" | "get_status" | "set_model" | "apply_flag_settings";
type Option = "effort" | "serviceTier" | "resume" | "modelRequests" | "mcpServers";

function failedInitialization(message: JsonRecord): boolean {
  return message.type === "result" && message.subtype === "error_during_execution";
}

function isMissingResumeError(error: unknown): boolean {
  return typeof error === "string" && (
    error.startsWith("No conversation found with session ID")
    || error.includes("is not a UUID and does not match any session title")
  );
}

function refusalFor(answer: JsonRecord | Error, option: Option, requested: string, options: SessionOptions): string | null {
  if (answer instanceof Error) {
    return option === "mcpServers"
      ? `${answer.message}, so MCP config cannot be confirmed`
      : `${answer.message}, so ${option} ${requested} cannot be confirmed`;
  }
  if (failedInitialization(answer)) {
    const errors = Array.isArray(answer.errors) ? answer.errors.filter((error): error is string => typeof error === "string") : [];
    return errors.join("\n") || "claude initialization failed (result/error_during_execution)";
  }
  if (option === "modelRequests") { return "Claude could not confirm its model request capture settings"; }
  if (option === "effort") { return claudeEffortRefusal(requested, answer, options.effortFallback); }
  if (option === "serviceTier") { return claudeServiceTierRefusal(requested, answer, options.serviceTierFallback); }
  const response = asRecord(answer.response);
  if (response?.subtype !== "success") {
    return option === "mcpServers"
      ? `claude could not initialize MCP config (${typeof response?.error === "string" ? response.error : "no success answer"})`
      : `claude could not resume ${requested} (initialize: ${typeof response?.error === "string" ? response.error : "no success answer"})`;
  }
  return options.serviceTier === undefined || option === "mcpServers" ? null : claudeServiceTierRefusal(options.serviceTier, answer, options.serviceTierFallback);
}

/** Successful readbacks contain private configuration or account details, never error diagnostics. */
function failureNative(answer: JsonRecord | Error): JsonRecord | undefined {
  if (answer instanceof Error) { return undefined; }
  if (failedInitialization(answer)) { return answer; }
  const response = asRecord(answer.response);
  return response?.subtype === "error" ? response : undefined;
}

interface Pending {
  readonly id: string;
  readonly method: Method;
  readonly settle: (answer: JsonRecord | Error) => void;
}
interface OpenSettings {
  /** True for private readbacks, whose account details and configuration must not enter records. */
  consume(message: JsonRecord): boolean;
  exited(code: number | null): void;
  /** Runs the open-time readbacks and returns the confirmed `get_settings` answer when one ran. */
  confirm(options: SessionOptions, capture?: ClaudeModelRequests): Promise<JsonRecord | null>;
  /** Every opening readback is over: later SessionStart hooks no longer matter. */
  opened(): void;
  configure(configuration: SessionConfiguration, report: (body: FrameBody) => void): Promise<ResponseBody>;
  disposing(): void;
  /**
   * A resume's token baseline: claude's `get_usage` `session.model_usage`,
   * the running total the resumed process continues (token-usage.ts). Never
   * throws or stops the process: a timeout, an exit, an error answer or one
   * without session totals is an unknown baseline. The answer also carries
   * account data (subscription, rate-limit windows), so it stays private
   * like the others.
   */
  usageBaseline(): Promise<ClaudeUsageBaseline>;
  /** A resumed or forked session's id as claude reports it (`get_status`, fork-identity.ts); rejects and stops the process unless it is `expected`. */
  confirmSessionId(expected: string, options: SessionOptions): Promise<void>;
}

async function releaseMcpConfig(child: ClaudeProcess): Promise<void> {
  if (child.releaseMcpConfig === undefined) { return; }
  try { child.releaseMcpConfig(); } catch (error) {
    child.kill();
    await child.exited;
    throw error;
  }
}

/**
 * Bounded native readbacks at open, consumed before the ordinary projection stream.
 * `openReadbackMs` (`SessionOptions.openReadbackTimeoutMs`) budgets those readbacks only;
 * a later live configure keeps `limits`.
 */
export function claudeOpenSettings(child: ClaudeProcess, limits: ClaudeOpenLimits = claudeOpenLimits, openReadbackMs: number = limits.readbackMs): OpenSettings {
  const deadline = new ClaudeOpenDeadline({ ...limits, readbackMs: openReadbackMs });
  let pending: Pending | null = null;
  const privateIds = new Set<string>();
  const lifetime: { exited: boolean; disposing: boolean; code: number | null; failure: JsonRecord | null } = { exited: false, disposing: false, code: null, failure: null };
  let opening = true;
  let confirming = true;
  const exitError = (method: Method): Error => new Error(`claude exited (code ${String(lifetime.code)}) before answering ${method}`);
  const confirm = async (method: Method, option: Option, options: SessionOptions, capture?: ClaudeModelRequests): Promise<JsonRecord | null> => {
    const requested = option === "mcpServers" ? "mcpServers" : options[option];
    if (requested === undefined) { return null; }
    const { redact } = sessionCredentialRedactor(options);
    const { promise, resolve } = Promise.withResolvers<JsonRecord | Error>();
    const id = `oar-${option}-${randomUUID()}`;
    pending = { id, method, settle: resolve };
    privateIds.add(id);
    deadline.start(method, resolve);
    try {
      if (lifetime.failure !== null) { resolve(lifetime.failure); }
      else if (lifetime.exited) { resolve(exitError(method)); }
      else { child.write(method === "get_settings" ? claudeSettingsRequest(id) : `${JSON.stringify({ type: "control_request", request_id: id, request: { subtype: method } })}\n`); }
      const answer = await promise;
      const reported = asRecord(asRecord(asRecord(answer)?.response)?.response);
      if (method === "get_settings" && capture !== undefined) {
        verifyClaudeModelRequestSetting(reported, capture.setting);
      }
      if (method === "initialize") {
        const provider = asRecord(reported?.account)?.apiProvider;
        if (typeof provider === "string") { capture?.setProvider(provider); }
      }
      const confirmedCapture = option === "modelRequests" && !(answer instanceof Error) && asRecord(answer.response)?.subtype === "success";
      const refusal = confirmedCapture ? null : refusalFor(answer, option, requested, options);
      if (refusal !== null) {
        const native = failureNative(answer);
        const cause = native === undefined ? undefined : nativeErrorCause(method, native, redact);
        // Only a missing-resume result that won the initialize readback.
        // Prose is the last resort, pinned by claude-missing-resume.json.
        if (option === "resume" && method === "initialize" && native !== undefined && failedInitialization(native)
          && Array.isArray(native.errors) && isMissingResumeError(native.errors[0]) && cause !== undefined) {
          throw new SessionNotFoundError(redact(requested), redact(refusal), cause);
        }
        if (option === "modelRequests") { throw new UnsupportedOptionError(option, redact(refusal)); }
        throw new Error(redact(refusal), cause === undefined ? undefined : { cause });
      }
      return method === "get_settings" && !(answer instanceof Error) ? answer : null;
    } catch (error) {
      child.kill();
      await child.exited;
      throw error;
    } finally {
      deadline.stop();
      pending = null;
    }
  };
  const control = async (method: Extract<Method, "get_settings" | "set_model" | "apply_flag_settings">, request: JsonRecord): Promise<JsonRecord | Error> => {
    const { promise, resolve } = Promise.withResolvers<JsonRecord | Error>();
    const id = `oar-configure-${randomUUID()}`;
    pending = { id, method, settle: resolve };
    privateIds.add(id);
    const timer = setTimeout(() => { resolve(new ClaudeLiveControlError("error", `claude did not answer ${method} within ${String(limits.readbackMs)} ms`)); }, limits.readbackMs);
    try {
      if (lifetime.disposing) { resolve(new ClaudeLiveControlError("disposed", `session disposed while waiting for ${method}`)); }
      else if (lifetime.exited) { resolve(new ClaudeLiveControlError("runtime_exited", exitError(method).message)); }
      else {
        try { child.write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`); }
        catch (error) { resolve(new ClaudeLiveControlError("error", error instanceof Error ? error.message : String(error))); }
      }
      return await promise;
    } finally {
      clearTimeout(timer);
      privateIds.delete(id);
      pending = null;
    }
  };
  return {
    consume(message) {
      if (opening) { deadline.consume(message); }
      if (confirming && failedInitialization(message)) {
        lifetime.failure = message;
        pending?.settle(message);
      }
      const id = claudeControlResponseId(message);
      if (pending !== null && id === pending.id) { pending.settle(message); }
      const privateResponse = id !== null && (privateIds.has(id) || id.startsWith("oar-configure-"));
      if (id !== null && id.startsWith("oar-configure-")) { privateIds.delete(id); }
      return privateResponse;
    },
    exited(code) {
      lifetime.exited = true;
      lifetime.code = code;
      if (pending !== null) { pending.settle(lifetime.disposing ? new ClaudeLiveControlError("disposed", `session disposed while waiting for ${pending.method}`) : new ClaudeLiveControlError("runtime_exited", exitError(pending.method).message)); }
    },
    disposing() {
      lifetime.disposing = true;
      if (pending !== null) { pending.settle(new ClaudeLiveControlError("disposed", `session disposed while waiting for ${pending.method}`)); }
    },
    async confirmSessionId(expected, options) {
      const { redact } = sessionCredentialRedactor(options);
      const { promise, resolve } = Promise.withResolvers<JsonRecord | Error>();
      const id = `oar-status-${randomUUID()}`;
      pending = { id, method: "get_status", settle: resolve };
      privateIds.add(id);
      deadline.start("get_status", resolve);
      try {
        if (lifetime.exited) { resolve(exitError("get_status")); } else {
          // A closed stdin (EPIPE) throws here: it is a refusal too, so the process is still stopped.
          try { child.write(claudeStatusRequest(id)); } catch (error) { resolve(error instanceof Error ? error : new Error(String(error))); }
        }
        const answer = await promise;
        const refusal = claudeForkIdRefusal(expected, answer, options.fork === undefined ? "resume" : "fork");
        if (refusal !== null) {
          const native = failureNative(answer);
          const cause = native === undefined ? undefined : nativeErrorCause("get_status", native, redact);
          child.kill();
          await child.exited;
          throw new Error(redact(refusal), cause === undefined ? undefined : { cause });
        }
      } finally {
        deadline.stop();
        pending = null;
      }
    },
    async usageBaseline() {
      if (lifetime.exited) { return { kind: "unknown" }; }
      const { promise, resolve } = Promise.withResolvers<JsonRecord | Error>();
      const id = `oar-usage-${randomUUID()}`;
      pending = { id, method: "get_usage", settle: resolve };
      privateIds.add(id);
      deadline.start("get_usage", resolve);
      try {
        // skip_behaviors: the answer's local-transcript scan is not needed.
        try {
          child.write(`${JSON.stringify({ type: "control_request", request_id: id, request: { subtype: "get_usage", skip_behaviors: true } })}\n`);
        } catch (error) {
          resolve(error instanceof Error ? error : new Error(String(error)));
        }
        return claudeUsageBaseline(await promise);
      } finally {
        deadline.stop();
        pending = null;
      }
    },
    async confirm(options, capture) {
      try {
        // Missing resumes report a result error and exit without an initialize
        // answer. Confirm that handshake before any settings readback.
        const init = options.resume !== undefined ? "resume" : (options.serviceTier !== undefined ? "serviceTier" : undefined);
        if (init === "resume") { await confirm("initialize", init, options, capture); }
        const settings = options.effort !== undefined ? "effort" : (capture === undefined ? undefined : "modelRequests");
        const settingsAnswer = settings === undefined ? null : await confirm("get_settings", settings, options, capture);
        if (init === "serviceTier") { await confirm("initialize", init, options, capture); }
        if (init === undefined && capture !== undefined) { await confirm("initialize", "modelRequests", options, capture); }
        if (init === undefined && capture === undefined && child.mcpConfigFile === true) { await confirm("initialize", "mcpServers", options, capture); }
        await releaseMcpConfig(child);
        return settingsAnswer;
      } finally {
        confirming = false;
        lifetime.failure = null;
      }
    },
    opened() {
      deadline.stop();
      opening = false;
    },
    configure: async (configuration, report) => {
      const result = await claudeLiveConfigure(configuration, control, report);
      return result;
    },
  };
}
