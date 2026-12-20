/* oxlint-disable import/max-dependencies -- ACP session listing composes startup, initialization and bounded process cleanup. */
import { RequestError } from "@agentclientprotocol/sdk";
import path from "node:path";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { SessionOptions } from "../../contracts/session-options.js";
import { assertQueryTimeout, withQueryDeadline } from "../executable/query.js";
import { sessionEnvironment } from "../environment.js";
import { asRecord, asRecordList } from "../json.js";
import { sessionCredentialRedactor } from "../credential-redactor.js";
import { initializeAcpConnection } from "./initialize.js";
import { acpLaunchArgs } from "./launch-args.js";
import { openDeadline } from "./open-steps.js";
import { hasAcpCapability, type AcpSessionProfile } from "./profile.js";
import { createAcpClient, methods, startAcpProcess } from "./process.js";

export type AcpSessionListProfile = Pick<AcpSessionProfile,
  "args" | "withLaunchArgs" | "acquireStartup" | "environment" | "initializeTimeoutMs" | "requestTimeoutMs" | "initializeMeta" | "clientCapabilitiesMeta" | "selectAuthMethod">;

/** ACP session-list query options, with cwd used for both startup and native filtering. */
export interface AcpSessionListOptions {
  readonly cwd?: string;
  readonly cursor?: string | null;
  readonly timeoutMs?: number;
  readonly env?: SessionOptions["env"];
}

/** Native ACP session metadata; extension fields are retained. */
export interface AcpNativeSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title?: string | null;
  readonly updatedAt?: string | null;
  readonly additionalDirectories?: readonly string[];
  readonly [native: string]: unknown;
}

export type AcpSessionListOutcome =
  | {
    readonly kind: "ok";
    readonly sessions: readonly AcpNativeSession[];
    readonly nextCursor?: string | null;
    readonly [native: string]: unknown;
  }
  | { readonly kind: "unsupported"; readonly reason: "unsupported_installation" | "endpoint_unavailable" };

function isNativeSession(session: Record<string, unknown>): session is AcpNativeSession {
  return typeof session.sessionId === "string" && session.sessionId.length > 0 && typeof session.cwd === "string" && session.cwd.length > 0;
}

function projectSessionList(result: unknown): Extract<AcpSessionListOutcome, { readonly kind: "ok" }> {
  const root = asRecord(result);
  const sessions = asRecordList(root?.sessions);
  if (root === null || !Array.isArray(root.sessions) || sessions.length !== root.sessions.length
    || !sessions.every(session => isNativeSession(session))
    || (root.nextCursor !== undefined && root.nextCursor !== null && typeof root.nextCursor !== "string")) {
    throw new TypeError("ACP session/list returned an unexpected page");
  }
  return {
    ...root,
    kind: "ok",
    sessions,
    ...(root.nextCursor === undefined ? {} : { nextCursor: root.nextCursor }),
  };
}

export async function listAcpSessions(
  installation: AvailableInstallation,
  profile: AcpSessionListProfile,
  options: AcpSessionListOptions | undefined,
  runtimeName: string,
): Promise<AcpSessionListOutcome> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  assertQueryTimeout(timeoutMs);
  if (installation.via !== "executable") { return { kind: "unsupported", reason: "unsupported_installation" }; }
  const state: { inCall: boolean; aborted: boolean } = { inCall: false, aborted: false };
  try {
    return await withQueryDeadline(`${runtimeName} session listing`, timeoutMs, async (signal, own) => {
      const startedAt = performance.now();
      const remaining = (): number => Math.max(0, timeoutMs - (performance.now() - startedAt));
      signal.addEventListener("abort", () => { state.aborted = true; }, { once: true });
      const sessionOptions: SessionOptions = {
        cwd: options?.cwd === undefined ? process.cwd() : path.resolve(options.cwd),
        ...(options?.env === undefined ? {} : { env: options.env }),
      };
      const releaseStartup = profile.acquireStartup === undefined ? undefined : await profile.acquireStartup(sessionOptions, remaining(), signal);
      try {
        const environment = profile.environment?.(sessionOptions) ?? sessionEnvironment(options?.env);
        const redact = sessionCredentialRedactor(options?.env === undefined ? {} : { env: options.env });
        const runtime = own(startAcpProcess(installation.command, acpLaunchArgs(profile, sessionOptions), createAcpClient({ name: "oar-session-list" }), {
          cwd: sessionOptions.cwd,
          env: environment,
          redact: redact.redact,
        }));
        if (releaseStartup !== undefined) { void runtime.exited.then(releaseStartup, releaseStartup); }
        const initialized = await initializeAcpConnection(runtime, profile, sessionOptions, () => {}, startedAt, undefined, { timeoutMs });
        releaseStartup?.();
        signal.throwIfAborted();
        const sessionCapabilities = asRecord(asRecord(initialized.agentCapabilities)?.sessionCapabilities);
        if (!hasAcpCapability(sessionCapabilities?.list)) { return { kind: "unsupported", reason: "endpoint_unavailable" }; }
        state.inCall = true;
        const params = {
          ...(options?.cwd === undefined ? {} : { cwd: sessionOptions.cwd }),
          ...(options?.cursor === undefined || options.cursor === null ? {} : { cursor: options.cursor }),
        };
        const result = await openDeadline(runtime, methods.agent.session.list, timeoutMs,
          // oxlint-disable-next-line typescript/promise-function-async -- Return the SDK's native request promise.
          requestOptions => runtime.connection.agent.request(methods.agent.session.list, params, requestOptions), { startedAt });
        return projectSessionList(result);
      } finally {
        releaseStartup?.();
      }
    });
  } catch (error) {
    if (error instanceof RangeError) { throw error; }
    if (state.inCall && !state.aborted && error instanceof RequestError && error.code === -32_601) {
      return { kind: "unsupported", reason: "endpoint_unavailable" };
    }
    throw new Error(`Failed to list ${runtimeName} sessions`, { cause: error });
  }
}
