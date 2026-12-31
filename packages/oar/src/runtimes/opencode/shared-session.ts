/* oxlint-disable import/max-dependencies -- Vendor sharing composes the existing ACP transport, profile and scoped admission policy. */
import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { SessionOptions, StartSession } from "../../contracts/session.js";
import { environmentValue, sessionEnvironment } from "../../shared/environment.js";
import { closeAcpSession } from "../../shared/acp/profile.js";
import type { AcpProcess } from "../../shared/acp/process.js";
import { sharedAcpSession } from "../../shared/acp/shared-session.js";
import type { AcpUnattributed } from "../../shared/acp/routing.js";
import { checkMcpServerNames } from "../../shared/mcp-servers.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import { asRecord } from "../../shared/json.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { opencodeChildAttribution } from "./attribution.js";
import { opencodeApprovalRefusals } from "./options.js";
import { opencodeSession, opencodeV2AcpProfile, opencodeV2RefusedSessionOptions } from "./session.js";
import { openCodeDiagnosticSummary } from "./sharing-diagnostics.js";
import { isOpenCodeSharedVersion } from "./sharing-admission.js";

async function directoryKeys(cwd: string): Promise<string[]> {
  const resolved = await realpath(cwd);
  const identity = await stat(resolved, { bigint: true });
  const directory = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  // File identity also catches case aliases on case-insensitive macOS volumes,
  // without conflating different directories on case-sensitive volumes.
  return [`path:${directory}`, ...(identity.ino === 0n ? [] : [`file:${identity.dev}:${identity.ino}`])];
}

/** Keep directory ownership after failed opens and disposal, until this native process is collected. */
export function openCodeDirectoryReservation(): (runtime: AcpProcess, options: SessionOptions) => Promise<string | null> {
  const used = new WeakMap<AcpProcess, Set<string>>();
  return async (runtime, options) => {
    const keys = await directoryKeys(options.cwd);
    const directories = used.get(runtime) ?? new Set<string>();
    if (keys.some(key => directories.has(key))) { return "OpenCode retains MCP configuration by directory until process exit; this canonical directory was already used on the shared process"; }
    // No await between check and reservation: concurrent aliases cannot both acquire the directory.
    for (const key of keys) { directories.add(key); }
    used.set(runtime, directories);
    return null;
  };
}

function processHome(options: SessionOptions): string {
  const env = sessionEnvironment(options.env);
  return environmentValue(env, process.platform === "win32" ? "USERPROFILE" : "HOME") ?? os.homedir();
}

/** Relative process inputs depend on the session cwd and lack the neutral-home launch evidence. */
function launchRefusal(command: string, options: SessionOptions): string | null {
  if (options.fork !== undefined) { return "OpenCode shared placement has no verified ownership of a forked session"; }
  if ((options.launchArgs?.length ?? 0) > 0) { return "OpenCode shared placement has no startup-directory evidence for custom launchArgs"; }
  if (!path.isAbsolute(command) && /[/\\]/u.test(command)) { return "OpenCode shared placement requires an absolute executable path or a PATH command"; }
  const env = sessionEnvironment(options.env);
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
    const value = environmentValue(env, key);
    if (value !== undefined && value !== "" && !path.isAbsolute(value)) { return "OpenCode shared placement has no startup-directory evidence for relative home or configuration paths"; }
  }
  if (!path.isAbsolute(processHome(options))) { return "OpenCode shared placement requires an absolute process home"; }
  const search = environmentValue(env, "PATH");
  if (search !== undefined && search.split(path.delimiter).some(entry => !path.isAbsolute(entry))) {
    return "OpenCode shared placement has no startup-directory evidence for relative PATH entries";
  }
  return null;
}

function isolatedOnlyRefusal(options: SessionOptions): { readonly option: "approvals" | "systemPrompt" | "appendSystemPrompt"; readonly reason: string } | null {
  if (options.approvals !== undefined) {
    return { option: "approvals", reason: "OpenCode approval rules require an isolated process" };
  }
  const prompt = options.systemPrompt !== undefined ? "systemPrompt" : (options.appendSystemPrompt !== undefined ? "appendSystemPrompt" : null);
  return prompt === null
    ? null
    : { option: prompt, reason: "OpenCode shared placement serves several sessions from one process, which cannot carry one session's prompt configuration" };
}

export function createOpenCodeSharedSession(diagnostic: (entry: AcpUnattributed) => void = openCodeDiagnosticSummary()): StartSession {
  const open = sharedAcpSession(opencodeV2AcpProfile, {
    processCwd: processHome,
    reserveSession: openCodeDirectoryReservation(),
    initializationRefusal: response => isOpenCodeSharedVersion(asRecord(response.agentInfo)?.version) ? null
      : "OpenCode shared placement requires the running process to report agentInfo.version 2.2.3 or 2.2.5",
    associations: (method, params) => {
      const child = method === "session/update" ? opencodeChildAttribution(params) : null;
      return child === null ? [] : [{ parent: child.parent, child: child.sessionId }];
    },
    cleanup: closeAcpSession, diagnostic,
  });
  return withSessionCredentials(async (installation, options, _credentials, context) => {
    refuseSessionOptions({ ...opencodeV2RefusedSessionOptions, ...opencodeApprovalRefusals(installation) }, options);
    checkMcpServerNames(options.mcpServers ?? []);
    if (installation.via !== "executable") { throw new Error("opencode requires an executable installation"); }
    // Session prompts and approval rules travel in the process's own OPENCODE_CONFIG_CONTENT, which a shared process cannot carry per session.
    const isolatedOnly = isolatedOnlyRefusal(options);
    const refusal = isolatedOnly?.reason ?? launchRefusal(installation.command, options);
    if (refusal !== null) {
      if (context.requested === "auto") { const session = await opencodeSession(installation, options, { ...context, placement: "isolated" }); return session; }
      throw new UnsupportedOptionError(isolatedOnly?.option ?? "placement", refusal);
    }
    // Reject unreadable directories before acquiring or spawning a pooled process.
    // Reservation re-reads the identity after acquisition, then checks and claims atomically.
    await directoryKeys(options.cwd);
    const session = await open(installation, options, context); return session;
  }, "shared");
}
