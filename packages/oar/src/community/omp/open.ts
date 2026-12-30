/* oxlint-disable import/max-dependencies -- Native startup composes the session, error, process and credential helpers. */
import { open } from "node:fs/promises";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session.js";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import { ResumeCwdError } from "../../contracts/resume-cwd-error.js";
import { RuntimeFailureError } from "../../contracts/runtime-failure-error.js";
import { SessionNotFoundError } from "../../contracts/session-not-found-error.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { spawnLineProcess, type LineProcess } from "../../shared/executable/index.js";
import { reportedStderr } from "../../shared/executable/reported-stderr.js";
import type { CredentialRedactor } from "../../shared/credential-redactor.js";
import { asRecord, parseJson, type JsonRecord } from "../../shared/json.js";
import { nativePromptFiles } from "../../shared/prompt-files.js";
import { sameDirectory } from "../../shared/same-directory.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { ompRpcControl, type OmpRpcControl } from "./control.js";
import { ompRefusedSessionOptions } from "./options.js";

/*
 * Opening one `omp --mode rpc` process (docs/rpc.md "Startup"; probe:
 * experiments/omp-rpc): refuse what omp cannot honor before it starts, then
 * `ready`, `negotiate_protocol` v2 when offered, and `get_state`, whose
 * session id, saved directory, model and thinking level are read back
 * against what was asked.
 */

const OMP_THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"]);

/** Refused before omp starts: declared refusals, then the values omp's flags cannot take. */
export function validateOmpOptions(options: SessionOptions): void {
  refuseSessionOptions(ompRefusedSessionOptions, options);
  if (options.effort !== undefined && !OMP_THINKING_LEVELS.has(options.effort)) {
    throw new UnsupportedOptionError("effort", `omp has no thinking level "${options.effort}"; it takes ${[...OMP_THINKING_LEVELS].join(", ")}`);
  }
  if (options.model !== undefined && (options.model.trim() === "" || options.model.startsWith("-"))) {
    throw new UnsupportedOptionError("model", "model must be omp's provider/model id, not empty and not starting with -");
  }
  if (options.systemPrompt === "") {
    throw new UnsupportedOptionError("systemPrompt", "omp runs its own system prompt for an empty one, so it cannot replace the system prompt with an empty string");
  }
}

/**
 * omp's launch line: RPC mode, no title model call, yolo approvals for this
 * process only (OAR has no host to answer omp's approval dialogs), and the
 * session's model, thinking level, resume target and persistence.
 */
export function ompArgs(options: SessionOptions): readonly string[] {
  return [
    "--mode", "rpc",
    "--no-title",
    "--approval-mode", "yolo",
    ...(options.model === undefined ? [] : ["--model", options.model]),
    ...(options.effort === undefined ? [] : ["--thinking", options.effort]),
    ...(options.resume === undefined ? [] : ["--resume", options.resume]),
    ...(options.ephemeral === true ? ["--no-session"] : []),
  ];
}

export const modelOf = (state: JsonRecord): string | null => {
  const model = asRecord(state.model);
  return typeof model?.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : null;
};

/** The `cwd` of an omp session file's header: the first `session` record after its optional title line. */
async function savedCwd(sessionFile: unknown): Promise<string | null> {
  if (typeof sessionFile !== "string") { return null; }
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(sessionFile, "r");
    const buffer = Buffer.alloc(65_536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    for (const line of text.split("\n").slice(0, 4)) {
      const record = asRecord(parseJson(line));
      if (record?.type === "session") { return typeof record.cwd === "string" ? record.cwd : null; }
    }
  } catch { /* Unreadable: the caller refuses an unconfirmed resume. */ } finally {
    await handle?.close().catch(() => { /* Best-effort close on a read-only probe. */ });
  }
  return null;
}

/** What omp said at open, checked against what the session asked for. */
async function confirmOpen(options: SessionOptions, state: JsonRecord): Promise<void> {
  const sessionId = typeof state.sessionId === "string" ? state.sessionId : "";
  if (options.resume !== undefined) {
    // `--resume` also takes an id prefix; OAR resumes exactly the id it was given.
    if (sessionId !== options.resume) {
      throw new SessionNotFoundError(options.resume, `omp has no session ${options.resume}`, { method: "--resume", native: { sessionId } });
    }
    // omp runs a resumed session in its saved directory, whatever the launch cwd (probe: resume-other-cwd).
    const saved = await savedCwd(state.sessionFile);
    if (saved === null) {
      throw new ResumeCwdError(`could not verify the saved directory of session ${sessionId}, so it was not resumed; omp resumes a session only in its saved directory`, { sessionId, requestedCwd: options.cwd, reason: "cwd_unreported" });
    }
    if (!sameDirectory(saved, options.cwd)) {
      throw new ResumeCwdError(`session ${sessionId} lives in ${saved} and omp resumes it only there; the resume names ${options.cwd}`, { sessionId, requestedCwd: options.cwd, reason: "other_cwd", savedCwd: saved });
    }
  }
  const model = modelOf(state);
  if (options.model !== undefined && options.model !== model) {
    throw new ModelConfirmationError(`omp did not apply model ${options.model}: the session reports ${model ?? "no model"}`, { requested: options.model, reported: model });
  }
  const level = typeof state.thinkingLevel === "string" ? state.thinkingLevel : null;
  if (options.effort !== undefined && options.effort !== level) {
    const offered = Array.isArray(state.thinkingLevels) ? state.thinkingLevels.filter((entry): entry is string => typeof entry === "string" && entry !== "auto") : [];
    // omp fits a level the model does not list to a nearby one (medium → low on a low/high model) and reports the result.
    throw new UnsupportedOptionError("effort", `omp runs thinking level ${level ?? "none"} for a requested "${options.effort}" on ${model ?? "this model"}, which offers ${offered.join(", ")}`);
  }
}

/** Startup failures omp reports only on stderr before it exits. */
function openFailure(error: unknown, options: SessionOptions, stderr: string): unknown {
  if (options.resume !== undefined && stderr.includes(`Session "${options.resume}" not found`)) {
    return new SessionNotFoundError(options.resume, `omp has no session ${options.resume}`, { method: "--resume", native: { stderr } });
  }
  if (options.model !== undefined && stderr.includes(`Model "${options.model}" not found`)) {
    return new RuntimeFailureError("model_unavailable", `omp has no model ${options.model}`, { cause: error });
  }
  return error;
}

export interface OpenOmpRpc {
  readonly child: LineProcess;
  readonly control: OmpRpcControl;
  /** omp's `get_state` answer at open. */
  readonly state: JsonRecord;
}

/** omp's process; `ended` runs once it is gone, or could not start. */
function spawnOmp(command: string, args: readonly string[], options: SessionOptions, ended: () => void): LineProcess {
  try {
    const child = spawnLineProcess(command, args, {
      cwd: options.cwd,
      env: sessionEnvironment(options.env),
      killTree: true,
      shutdown: "stdin",
      inheritStderr: false,
    });
    child.onExit(ended);
    return child;
  } catch (error) {
    ended();
    throw error;
  }
}

/** Start omp, handshake and confirm the open; every frame goes to `receive`, the handshake's too. */
export async function openOmpRpc(command: string, options: SessionOptions, credentials: CredentialRedactor, receive: (frame: JsonRecord) => void): Promise<OpenOmpRpc> {
  validateOmpOptions(options);
  // `--system-prompt` reads a file it is given as it stands, and again whenever omp rebuilds its prompt.
  const prompts = await nativePromptFiles("oar-omp-prompts-", options, { system: "--system-prompt", append: "--append-system-prompt" });
  const child = spawnOmp(command, [...ompArgs(options), ...prompts?.args ?? []], options, () => { prompts?.remove(); });
  const control = ompRpcControl(child, receive, credentials.redact);
  // Listen for `ready` before the first stdout line can arrive.
  const handshake = control.handshake();
  try {
    await child.spawned;
    await handshake;
    const response = await control.request({ type: "get_state" });
    if (!response.success) { throw new Error(`omp refused get_state: ${response.error ?? "no reason given"}`); }
    const state = asRecord(response.data) ?? {};
    await confirmOpen(options, state);
    return { child, control, state };
  } catch (error) {
    child.kill();
    await child.exited;
    const stderr = reportedStderr(child.diagnostics(), credentials.redact);
    throw credentials.redactValue(openFailure(error, options, stderr));
  }
}

/** omp is a native executable; there is no bundled or in-process omp. */
export function executableOf(installation: AvailableInstallation): string {
  if (installation.via !== "executable") { throw new Error("omp runs as an executable; this installation has none"); }
  return installation.command;
}
