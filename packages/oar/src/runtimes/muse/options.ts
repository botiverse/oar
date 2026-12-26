import path from "node:path";
import { UnsupportedOptionError } from "../../contracts/errors.js";
import { ModelConfirmationError } from "../../contracts/model-confirmation-error.js";
import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import type { McpServer, RuntimeEventBody, SessionOptions } from "../../contracts/session.js";
import { resolvedAdditionalDirectories } from "../../shared/additional-directories.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { checkMcpServerNames, givenMcpServers, isHttpMcpServer } from "../../shared/mcp-servers.js";
import { checkSessionName, refuseSessionOptions } from "../../shared/session-options.js";
import { uuidv7 } from "./uuidv7.js";

export type MuseOpenMethod = "session/start" | "session/resume" | "session/fork";
export type MuseApprovalMode = "allowAll" | "promptUnmatched" | "denyUnmatched";

/** Map OAR's host policy to the closed MSP ApprovalMode enum. */
export function museApprovalMode(options: SessionOptions): MuseApprovalMode | undefined {
  if (options.approvals === "host") { return "promptUnmatched"; }
  if (options.approvals === "decline") { return "denyUnmatched"; }
  return options.nativePermissions === "inherit" ? undefined : "allowAll";
}

/** Explicit approval policies must use the human review profile. */
function musePermissionProfile(options: SessionOptions): ":ask-me" | undefined {
  return options.approvals === undefined ? undefined : ":ask-me";
}

export const museRefusedSessionOptions: RefusedSessionOptions = {
  resumeCwdPageTimeoutMs: "This adapter does not page through sessions to verify the saved directory",
  systemPrompt: "Muse Code MSP exposes developer instructions (`config.developerPrompt`, mapped to `appendSystemPrompt`), not a verified replacement for its base system prompt",
  modelRequests: "This adapter has no verified capture of the root agent's provider request",
  effortFallback: "This adapter does not support effort fallback; an open requires the requested effort level",
  openReadbackTimeoutMs: "This adapter has no adjustable budget for native readbacks at open",
  serviceTier: "Muse Code exposes no service tier selector",
  outputSchema: "Muse Code MSP `turn/start` exposes no structured output schema parameter",
  disallowedTools: "This adapter has no verified per-session tool-denial seam on `muse serve`",
  userConfiguration: "This adapter has no verified per-session user-configuration exclusion seam on `muse serve`",
  goals: "This adapter has not yet verified MSP `goal/*` against OAR's goal contract",
  endTurnProcessesOnAbort: "This adapter has not yet verified stopping an aborted turn's shell process tree on `muse serve`",
  nativeMemoryDefault: "Muse Code has no verified lowest-layer settings seam for disabling background memory below user configuration",
  sessionLogUpload: "This adapter has no verified switch to stop vendor log upload separate from model requests; OAR never mutates Contributor mode",
  ephemeral: "This adapter has no verified switch to open an ephemeral session without native persistence",
  maxTokens: "Muse Code MSP exposes no per-session output token cap",
};

/** Build MSP `SessionConfig.mcpServers` from OAR `McpServer[]`. */
export function museMcpServersConfig(servers: readonly McpServer[]): JsonRecord {
  checkMcpServerNames(servers);
  return Object.fromEntries(servers.map((server) => [
    server.name,
    isHttpMcpServer(server)
      ? {
          transport: "streamableHttp",
          url: server.url,
          ...(server.headers === undefined ? {} : { headers: server.headers }),
          ...(server.origin === "serveMcpTools" ? { mode: "required" } : {}),
        }
      : {
          transport: "stdio",
          command: server.command,
          ...(server.args === undefined ? {} : { args: [...server.args] }),
          ...(server.env === undefined ? {} : { env: server.env }),
        },
  ]));
}

/** Build `muse serve` CLI arguments for a session without touching Contributor mode. */
export function museServeArgs(options: SessionOptions): string[] {
  const args: string[] = [];
  if (options.nativePermissions !== "inherit" && options.approvals === undefined) {
    args.push("--disable-sandbox", "--trust-workspace");
  }
  if (options.userQuestions !== "host") {
    args.push("--disable-request-user-input");
  }
  if (options.launchArgs !== undefined) {
    args.push(...options.launchArgs);
  }
  return args;
}

function buildSessionConfig(options: SessionOptions): JsonRecord | undefined {
  const config: Record<string, unknown> = {};
  if (options.appendSystemPrompt !== undefined && options.appendSystemPrompt.trim().length > 0) {
    config.developerPrompt = options.appendSystemPrompt;
  }
  const mcpServers = givenMcpServers(options.mcpServers);
  if (mcpServers !== null) {
    config.mcpServers = museMcpServersConfig(mcpServers);
  }
  return Object.keys(config).length === 0 ? undefined : config;
}

function workspaceRoots(options: SessionOptions): string[] | undefined {
  const primary = path.resolve(options.cwd);
  const additional = resolvedAdditionalDirectories(options);
  return additional.length === 0 ? undefined : [...new Set([primary, ...additional])];
}

function refuseUnsupportedForkOptions(options: SessionOptions, roots: readonly string[] | undefined): void {
  if (options.appendSystemPrompt !== undefined && options.appendSystemPrompt.trim().length > 0) {
    throw new UnsupportedOptionError("appendSystemPrompt", "Muse MSP session/fork inherits developerPrompt from the source session and takes no config override");
  }
  if (givenMcpServers(options.mcpServers) !== null) {
    throw new UnsupportedOptionError("mcpServers", "Muse MSP session/fork inherits mcpServers from the source session and takes no config override");
  }
  if (roots !== undefined) {
    throw new UnsupportedOptionError("additionalDirectories", "Muse MSP session/fork inherits workspaceRoots from the source session");
  }
}

/** Build the MSP open request (`session/start`, `session/resume`, or `session/fork`). */
export function museSessionOpen(options: SessionOptions): {
  readonly method: MuseOpenMethod;
  readonly params: JsonRecord;
} {
  refuseSessionOptions(museRefusedSessionOptions, options);
  checkSessionName(options);
  const config = buildSessionConfig(options);
  // `approvals` is the explicit host policy. It must take precedence over a
  // saved/native permission mode so that the request can reach OAR. Omission
  // preserves the existing unattended allow-all default and `inherit` keeps
  // the vendor's saved policy.
  const approvalMode = museApprovalMode(options);
  const permissionProfile = musePermissionProfile(options);
  const approvalParams = approvalMode === undefined ? {} : {
    approvalMode,
    ...(permissionProfile === undefined ? {} : { permissionProfile }),
  };
  const roots = workspaceRoots(options);
  const root = path.resolve(options.cwd);

  if (options.resume === undefined) {
    return {
      method: "session/start",
      params: {
        commandId: uuidv7(),
        workspaceRoot: root,
        ...(roots === undefined ? {} : { workspaceRoots: roots }),
        ...(options.model === undefined ? {} : { modelId: options.model }),
        ...approvalParams,
        ...(config === undefined ? {} : { config }),
      },
    };
  }

  if (options.fork !== undefined) {
    refuseUnsupportedForkOptions(options, roots);
    const through = options.fork.through;
    return {
      method: "session/fork",
      params: {
        commandId: uuidv7(),
        sessionId: options.resume,
        excludeItems: true,
        ...(through === undefined ? {} : { cutPoint: { lastTurnId: through } }),
      },
    };
  }

  return {
    method: "session/resume",
    params: {
      commandId: uuidv7(),
      sessionId: options.resume,
      excludeItems: true,
      ...(roots === undefined ? {} : { workspaceRoot: root, workspaceRoots: roots }),
      ...(options.model === undefined ? {} : { modelId: options.model }),
      ...approvalParams,
      ...(config === undefined ? {} : { config }),
    },
  };
}

export interface MuseOpenReadback {
  readonly events: readonly RuntimeEventBody[];
  readonly refusal: Error | string | null;
  readonly needsModelSet: boolean;
  readonly needsEffortSet: boolean;
  readonly needsApprovalSet: boolean;
  readonly needsPermissionProfileSet: boolean;
}

function approvalStartRefusal(
  method: MuseOpenMethod,
  options: SessionOptions,
  reportedMode: string | undefined,
  reportedProfile: string | undefined,
): string | null {
  if (method !== "session/start" || options.approvals === undefined) { return null; }
  const requestedMode = museApprovalMode(options);
  if (reportedMode !== undefined && reportedMode !== requestedMode) {
    return `muse session/start reported approvalMode ${reportedMode}, not requested ${String(requestedMode)}`;
  }
  const requestedProfile = musePermissionProfile(options);
  if (reportedProfile !== undefined && reportedProfile !== requestedProfile) {
    return `muse session/start reported permissionProfile ${reportedProfile}, not requested ${String(requestedProfile)}`;
  }
  return null;
}

/** Inspect the `session/start`, `session/resume`, or `session/fork` reply against requested model and effort. */
export function museOpenReadback(
  method: MuseOpenMethod,
  options: SessionOptions,
  reply: JsonRecord,
): MuseOpenReadback {
  const session = asRecord(reply.session);
  const actualModel = typeof session?.modelId === "string" && session.modelId.length > 0 ? session.modelId : undefined;
  const activeTurnId = typeof session?.activeTurnId === "string" && session.activeTurnId.length > 0 ? session.activeTurnId : undefined;
  const events: RuntimeEventBody[] = [];
  if (actualModel !== undefined) {
    events.push({ kind: "model", model: actualModel });
  }
  if (activeTurnId !== undefined) {
    events.push({ kind: "turn_active" });
  }

  const isForkOrResume = method === "session/fork" || method === "session/resume";
  const needsModelSet = method === "session/fork" && options.model !== undefined && actualModel !== options.model;
  // MSP SessionStartParams/Session carry no reasoningEffort field; apply standing effort post-open.
  const needsEffortSet = options.effort !== undefined;
  const approvalRecord = asRecord(session?.approvalMode);
  const requestedApprovalMode = museApprovalMode(options);
  const reportedApprovalMode = typeof approvalRecord?.mode === "string" ? approvalRecord.mode : undefined;
  const needsApprovalSet = isForkOrResume && requestedApprovalMode !== undefined && reportedApprovalMode !== requestedApprovalMode;
  const permissionState = asRecord(session?.permissionState);
  const requestedPermissionProfile = musePermissionProfile(options);
  const reportedPermissionProfile = typeof permissionState?.profileId === "string" ? permissionState.profileId : undefined;
  const needsPermissionProfileSet = requestedPermissionProfile !== undefined && (
    method === "session/fork"
      ? reportedPermissionProfile !== requestedPermissionProfile
      : method === "session/resume" && reportedPermissionProfile !== undefined && reportedPermissionProfile !== requestedPermissionProfile
  );
  const approvalRefusal = approvalStartRefusal(method, options, reportedApprovalMode, reportedPermissionProfile);
  if (approvalRefusal !== null) {
    return {
      events,
      refusal: approvalRefusal,
      needsModelSet: false,
      needsEffortSet: false,
      needsApprovalSet: false,
      needsPermissionProfileSet: false,
    };
  }

  if (!needsModelSet && options.model !== undefined && actualModel !== options.model) {
    return {
      events,
      refusal: new ModelConfirmationError(
        `muse ${method} reported model ${actualModel ?? "(none)"}, not requested ${options.model}`,
        { requested: options.model, reported: actualModel ?? null },
      ),
      needsModelSet: false,
      needsEffortSet: false,
      needsApprovalSet: false,
      needsPermissionProfileSet: false,
    };
  }
  return { events, refusal: null, needsModelSet, needsEffortSet, needsApprovalSet, needsPermissionProfileSet };
}
