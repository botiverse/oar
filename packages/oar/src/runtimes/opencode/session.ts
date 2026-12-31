/* oxlint-disable import/max-dependencies -- Session profiles and assembly wire the native control, projection and lifecycle helpers. */
import type { RefusedSessionOptions } from "../../contracts/runtime.js";
import { withSessionCredentials } from "../../shared/session-credentials.js";
import { prepareOpenCodeApprovals } from "./approvals.js";
import { checkManagedLaunchArgs } from "../../shared/launch-args.js";
import { opencodeApprovalRefusals, opencodeRefusedSessionOptions, opencodeV1RefusedSessionOptions } from "./options.js";
import { opencodeCompaction, opencodeCompactionEvents } from "./compaction.js";
import { hasBackgroundChildUpdates, opencodeRelease } from "./version.js";
import { OPENCODE_CHILD_UPDATE, OPENCODE_CHILD_UPDATES, opencodeChildAttribution, opencodeChildTasks, opencodeChildUpdate, opencodeSpawnedSessions } from "./attribution.js";
import { refuseSessionOptions } from "../../shared/session-options.js";
import type { StartSession, Session } from "../../contracts/session.js";
import { acpSession, type AcpSessionProfile } from "../../shared/acp/session.js";
import { checkMcpServerNames } from "../../shared/mcp-servers.js";
import { opencodeFailureOutcome } from "./failure.js";
import { prepareOpenCodePrompts, validateOpenCodePrompts, verifyOpenCodeAgent } from "./prompt-config.js";
import { prepareOpenCodeV2Prompts, verifyOpenCodeAgents } from "./prompt-config-v2.js";
import { acquireOpenCodeStartup } from "./startup-gate.js";
import { opencodePromptTokenUsage } from "./token-usage.js";
import { opencodeRetryEvents } from "./retry.js";
import { opencodeSteering } from "./steering.js";

export const opencodeAcpProfile: AcpSessionProfile = {
  args: ["acp"],
  acquireStartup: acquireOpenCodeStartup,
  failureOutcome: opencodeFailureOutcome,
  validateOptions: (options) => { refuseSessionOptions(opencodeV1RefusedSessionOptions, options); },
  // The ACP layer forwards only its own sessions' parts: a `task` subagent
  // runs in a child session whose frames never reach this transport, so the
  // call shows only as the parent's tool call (opaque, tier #1).
  capabilities: { queue: { durable: false }, attribution: "opaque" },
  // Startup loads providers and the models.dev catalog before answering.
  requestTimeoutMs: 30_000,
  // No `authenticate`: the advertised `opencode-login` method answers `{}`;
  // credentials come from `opencode auth login` or provider env vars, and the
  // free opencode models need none.
  // `session/set_model` answers `{}` and 1.18.30 pushes nothing, though the
  // switch applies; `set_config_option` on `model` answers every option with
  // its current value, the new model's effort menu included.
  modelViaConfigOption: true,
  // A prompt sent while one runs is admitted as a user message and the
  // running loop reads it at its next step (session/prompt.ts runLoop); both
  // prompt RPCs are answered when the session goes idle. Live: a steer sent
  // 2.5 s into a shell call changed that turn's final reply.
  steerParams: () => ({}),
  // A resume naming another directory ran in the session's own (live
  // 2026-10-05: `pwd` printed the original directory), so a resume
  // elsewhere is refused from `session/list` (profile.ts).
  resumeKeepsSessionCwd: true,
  // These runtimes lack a unique native missing-session code (#294).
};

const directSession = acpSession(opencodeAcpProfile);
const { steerParams: _v1SteerParams, ...commonProfile } = opencodeAcpProfile;
/** v2 takes both prompt options through a session-local config overlay (prompt-config.ts), with per-release floors. */
export const opencodeV2RefusedSessionOptions: RefusedSessionOptions = opencodeRefusedSessionOptions;
export const opencodeV2AcpProfile: AcpSessionProfile = {
  ...commonProfile,
  wholeSessionFork: true,
  promptTokenUsage: opencodePromptTokenUsage,
  compaction: opencodeCompaction,
  projectUpdate: (update, receivedAt) => [...opencodeCompactionEvents(update), ...opencodeRetryEvents(update, receivedAt)],
  capabilities: { queue: { durable: false }, attribution: "nested" },
  attributeUpdate: opencodeChildAttribution,
  validateOptions: (options) => { refuseSessionOptions(opencodeV2RefusedSessionOptions, options); },
  // A concurrent `session/prompt` is refused; `steer` exists only where `initialize` advertises `_session/steering`.
  ...opencodeSteering,
};
/**
 * 2.3.0 runs subagents in the background and stops projecting a child on the
 * standard channel once its creating prompt ends. Declaring the capability moves
 * every child update to `opencode/session/child_update`. The 2.2.5 and 2.2.7
 * sources already read the same capability and would move their children too,
 * so only 2.3 and later declare it; older lines keep their verified projection.
 */
export const opencodeBackgroundChildProfile: AcpSessionProfile = {
  ...opencodeV2AcpProfile,
  clientCapabilitiesMeta: () => ({ [OPENCODE_CHILD_UPDATES]: true }),
  extensionNotifications: [OPENCODE_CHILD_UPDATE],
  childNotification: opencodeChildUpdate,
  spawnedSessions: opencodeSpawnedSessions,
  projectExtension: opencodeChildTasks,
};
const directV2Session = acpSession(opencodeV2AcpProfile);
const backgroundChildSession = acpSession(opencodeBackgroundChildProfile);

function withPromptCleanup(session: Session, cleanup: () => Promise<void>): Session {
  let unsubscribe: (() => void) | undefined = undefined;
  const observeCleanup = async (): Promise<void> => {
    try { await cleanup(); } catch { /* dispose awaits the same promise */ }
  };
  unsubscribe = session.rawEvents((record) => {
    if (record.kind === "response" && record.body.kind === "exited") {
      // Dispose also awaits this same cleanup promise and surfaces a failure.
      // Observe it here to avoid an unhandled rejection on unexpected exit.
      void observeCleanup();
      unsubscribe?.();
    }
  }, { sessionId: session.id, afterSeq: -1 });
  if (session.records().some((record) => record.kind === "response" && record.body.kind === "exited")) {
    unsubscribe();
  }
  let disposal: Promise<void> | undefined = undefined;
  const release = async (): Promise<void> => {
    try {
      await session.dispose();
    } finally {
      unsubscribe();
      await cleanup();
    }
  };
  return { ...session, dispose: async () => { disposal ??= release(); await disposal; } };
}

const AUTO_APPROVE_ARGS = new Set(["--auto", "--yolo", "--dangerously-skip-permissions"]);

export const opencodeSession: StartSession = withSessionCredentials(async (installation, options, _credentials, context) => {
  refuseSessionOptions({ ...opencodeRefusedSessionOptions, ...opencodeApprovalRefusals(installation) }, options);
  if (options.approvals !== undefined) {
    checkManagedLaunchArgs(options.launchArgs, AUTO_APPROVE_ARGS, (flag) => `OpenCode ${flag} can bypass host approvals`);
  }
  // Invalid MCP entries fail before even the release-line helper can start.
  checkMcpServerNames(options.mcpServers ?? []);
  if (installation.via !== "executable") { throw new Error("opencode requires an executable installation"); }
  const release = await opencodeRelease(installation, options);
  if (release.major === 2) {
    const background = hasBackgroundChildUpdates(release);
    const hasPrompts = options.systemPrompt !== undefined || options.appendSystemPrompt !== undefined;
    if (options.approvals === undefined && !hasPrompts) {
      return (background ? backgroundChildSession : directV2Session)(installation, options, context);
    }
    const prepared = hasPrompts
      ? await prepareOpenCodeV2Prompts(installation.command, release, options)
      : { options, cleanup: async (): Promise<void> => {} };
    try {
      const guarded = await prepareOpenCodeApprovals(installation.command, prepared.options);
      const session = await acpSession({
        ...(background ? opencodeBackgroundChildProfile : opencodeV2AcpProfile),
        // oxlint-disable-next-line typescript/promise-function-async -- Synchronous read-back through an async ACP hook.
        configureSession: ({ response }) => {
          guarded.verify(response);
          if (prepared.agents !== undefined) {
            verifyOpenCodeAgents(response, prepared.agents);
          }
          return Promise.resolve();
        },
      })(installation, guarded.options, context);
      return withPromptCleanup(session, prepared.cleanup);
    } catch (error) {
      await prepared.cleanup();
      throw error;
    }
  }
  refuseSessionOptions(opencodeV1RefusedSessionOptions, options);
  if (options.systemPrompt === undefined && options.appendSystemPrompt === undefined) {
    return directSession(installation, options, context);
  }
  // The prompts travel in OPENCODE_CONFIG_CONTENT, the session's MCP servers
  // in the ACP open as on the direct path, after validation above.
  validateOpenCodePrompts(options);
  const prepared = await prepareOpenCodePrompts(installation.command, options);
  try {
    const session = await acpSession({
      ...opencodeAcpProfile,
      // oxlint-disable-next-line typescript/promise-function-async -- Synchronous read-back through an async ACP hook.
      configureSession: ({ response }) => {
        if (prepared.agent !== undefined) {
          verifyOpenCodeAgent(response, prepared.agent);
        }
        return Promise.resolve();
      },
    })(installation, prepared.options, context);
    return withPromptCleanup(session, prepared.cleanup);
  } catch (error) {
    await prepared.cleanup();
    throw error;
  }
});
