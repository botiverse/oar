import { MAX_TIMER_MS } from "./timer.js";
import type { RefusableSessionOption, RefusedSessionOptions } from "../contracts/runtime.js";
import type { SessionOptions } from "../contracts/session.js";
import { UnsupportedOptionError } from "../contracts/errors.js";
import { hasMcpCredentials } from "./mcp-servers.js";
import { configurationExclusions, userConfigurationCategories } from "./user-configuration.js";
import { checkRetainedBytes, checkRetainedRecords } from "./record-retention.js";

/** The names of the `mcpServers` entries carrying a credential: `env` on a stdio entry, `headers` on an http one. */
function credentialEntries(options: SessionOptions): readonly string[] {
  return (options.mcpServers ?? []).filter((server) => hasMcpCredentials(server)).map((server) => server.name);
}

/** Whether `options` gives `key`: any defined value (including an empty schema), a non-empty map for `env`, a non-empty list for list options, an entry carrying a credential for `mcpServerCredentials`, `exclude` for `userConfiguration`, true for `ephemeral`, `goals` and `endTurnProcessesOnAbort`, any value for `fork`. */
export function sessionOptionGiven(options: SessionOptions, key: RefusableSessionOption): boolean {
  if (key === "ephemeral") { return options.ephemeral === true; }
  if (key === "goals") { return options.goals === true; }
  if (key === "endTurnProcessesOnAbort") { return options.endTurnProcessesOnAbort === true; }
  if (key === "userConfiguration" || key === "partialUserConfiguration") {
    const excluded = configurationExclusions(options.userConfiguration);
    return excluded.size > 0 && (key === "userConfiguration" || excluded.size < userConfigurationCategories.length);
  }
  if (key === "env") {
    return options.env !== undefined && Object.keys(options.env).length > 0;
  }
  if (key === "mcpServerCredentials") {
    return credentialEntries(options).length > 0;
  }
  if (key === "mcpServers" || key === "disallowedTools" || key === "launchArgs" || key === "additionalDirectories") {
    return options[key] !== undefined && options[key].length > 0;
  }
  return options[key] !== undefined;
}

/**
 * Reject an open that gives an option the runtime declares refused: an
 * `UnsupportedOptionError` naming it (`mcpServers` for
 * `mcpServerCredentials`), with the declared reason, followed by the refused
 * values for `disallowedTools` and the entries' names for
 * `mcpServerCredentials`.
 */
export function refuseSessionOptions(refused: RefusedSessionOptions, options: SessionOptions): void {
  checkRetainedBytes(options.retainedBytes);
  checkRetainedRecords(options.retainedRecords);
  for (const key of ["systemPrompt", "appendSystemPrompt", "env", "mcpServers", "mcpServerCredentials", "disallowedTools", "launchArgs", "effortFallback", "serviceTier", "serviceTierFallback", "additionalDirectories", "outputSchema", "name", "userConfiguration", "partialUserConfiguration", "ephemeral", "goals", "endTurnProcessesOnAbort", "fork", "nativeMemoryDefault", "sessionLogUpload", "nativePermissions", "modelRequests", "userQuestions", "approvals", "maxTokens", "resumeCwdPageTimeoutMs", "openReadbackTimeoutMs"] as const) {
    const reason = refused[key];
    if (reason === undefined || !sessionOptionGiven(options, key)) {
      continue;
    }
    if (key === "mcpServerCredentials") {
      throw new UnsupportedOptionError("mcpServers", `${reason}: ${JSON.stringify(credentialEntries(options))}`);
    }
    const option = key === "partialUserConfiguration" ? "userConfiguration" : key;
    throw new UnsupportedOptionError(option, key === "disallowedTools" ? `${reason}: ${JSON.stringify(options.disallowedTools)}` : reason);
  }
  checkBudget(options, "resumeCwdPageTimeoutMs", "page");
  checkBudget(options, "openReadbackTimeoutMs", "open readback");
  checkResume(options);
  checkFork(options);
  checkEphemeral(options);
  checkNativePermissions(options);
  checkEffortFallback(options);
  checkServiceTierFallback(options);
  checkUserQuestions(options);
  checkApprovals(options);
  checkMaxTokens(options);
}

/** A time budget Node's timers can hold. */
function checkBudget(options: SessionOptions, key: "resumeCwdPageTimeoutMs" | "openReadbackTimeoutMs", what: string): void {
  const budget = options[key];
  if (budget !== undefined && (!Number.isInteger(budget) || budget <= 0 || budget > MAX_TIMER_MS)) {
    throw new UnsupportedOptionError(key, `The ${what} timeout must be an integer from 1 to ${String(MAX_TIMER_MS)} milliseconds`);
  }
}

/**
 * Ephemeral opens skip native persistence; resuming an already-persisted
 * session without `fork` contradicts that and is refused before anything starts.
 */
function checkEphemeral(options: SessionOptions): void {
  if (options.ephemeral === true && options.resume !== undefined && options.fork === undefined) {
    throw new UnsupportedOptionError("ephemeral", "ephemeral cannot be combined with resume without fork; a resumed session is already persisted");
  }
}

/**
 * A blank `SessionOptions.resume`, one starting with `-` (which native CLIs
 * with optional `--resume` values read as a flag), or one with a NUL character
 * is refused before anything starts, across every runtime.
 */
export function checkResume(options: SessionOptions): void {
  const resume = options.resume;
  if (resume === undefined) { return; }
  if (resume.trim().length === 0 || resume.startsWith("-") || resume.includes("\0")) {
    throw new UnsupportedOptionError("resume", "resume must be a non-empty session id not starting with - and without NUL characters");
  }
}

/**
 * SessionOptions.fork on a runtime that takes it: `resume` names the source,
 * and a given `through` is a non-blank anchor without NUL characters (no
 * command line can carry one). Refused with `UnsupportedOptionError` on
 * `fork` before anything starts.
 */
function checkFork(options: SessionOptions): void {
  if (options.fork === undefined) { return; }
  if (options.resume === undefined) {
    throw new UnsupportedOptionError("fork", "fork copies the saved session resume names; give resume with the source session id");
  }
  const through = options.fork.through;
  if (through !== undefined && (through.trim().length === 0 || through.includes("\0"))) {
    throw new UnsupportedOptionError("fork", "fork.through must not be blank or contain NUL characters");
  }
}

/**
 * Reject any runtime value outside the `nativePermissions` union before
 * anything starts, so a typo or unmodeled value never silently falls back to
 * OAR's default bypass.
 */
function checkNativePermissions(options: SessionOptions): void {
  const value: unknown = options.nativePermissions;
  if (value !== undefined && value !== "inherit") {
    throw new UnsupportedOptionError("nativePermissions", `nativePermissions must be "inherit" when specified, received ${JSON.stringify(value)}`);
  }
}

/** Reject any runtime value but `"host"`, so a typo never opens a session whose questions nobody holds. */
function checkUserQuestions(options: SessionOptions): void {
  const value: unknown = options.userQuestions;
  if (value !== undefined && value !== "host") {
    throw new UnsupportedOptionError("userQuestions", `userQuestions must be "host" when specified, received ${JSON.stringify(value)}`);
  }
}

/** Reject an unknown approval policy before a runtime can silently fall back. */
function checkApprovals(options: SessionOptions): void {
  const value: unknown = options.approvals;
  if (value !== undefined && value !== "host" && value !== "decline") {
    throw new UnsupportedOptionError("approvals", `approvals must be "host" or "decline" when specified, received ${JSON.stringify(value)}`);
  }
}

/** Reject non-positive or non-integer `maxTokens` before anything starts. */
function checkMaxTokens(options: SessionOptions): void {
  const value: unknown = options.maxTokens;
  if (value === undefined) { return; }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    const shown = typeof value === "number" ? String(value) : JSON.stringify(value);
    throw new UnsupportedOptionError("maxTokens", `maxTokens must be a positive safe integer, received ${shown}`);
  }
}

/**
 * Reject runtime values outside the `effortFallback` union and reject
 * `effortFallback` without `effort` before anything starts.
 */
export function checkEffortFallback(options: SessionOptions): void {
  const value: unknown = options.effortFallback;
  if (value === undefined) { return; }
  if (value !== "lower" && value !== "any") {
    throw new UnsupportedOptionError("effortFallback", `effortFallback must be "lower" or "any" when specified, received ${JSON.stringify(value)}`);
  }
  if (options.effort === undefined) {
    throw new UnsupportedOptionError("effortFallback", "effortFallback requires effort to be specified");
  }
}

/**
 * Reject runtime values outside the `serviceTierFallback` union and reject
 * `serviceTierFallback` without `serviceTier` before anything starts.
 */
function checkServiceTierFallback(options: SessionOptions): void {
  const value: unknown = options.serviceTierFallback;
  if (value === undefined) { return; }
  if (value !== "default") {
    throw new UnsupportedOptionError("serviceTierFallback", `serviceTierFallback must be "default" when specified, received ${JSON.stringify(value)}`);
  }
  if (options.serviceTier === undefined) {
    throw new UnsupportedOptionError("serviceTierFallback", "serviceTierFallback requires serviceTier to be specified");
  }
}

/**
 * A blank SessionOptions.name, or one with a NUL character, is refused before
 * anything starts, as invalid `additionalDirectories` are: claude and pi
 * would open unnamed without a word, codex would refuse a blank one only
 * after the thread opened (pi's own `--name` refuses it the same way), and
 * no command line can carry a NUL.
 */
export function checkSessionName(options: SessionOptions): void {
  if (options.name !== undefined && (options.name.trim().length === 0 || options.name.includes("\0"))) {
    throw new UnsupportedOptionError("name", "name must not be blank or contain NUL characters");
  }
}
