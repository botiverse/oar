import type { AvailableInstallation } from "../../contracts/installation.js";
import { redactEnvQuery } from "../../shared/runtime.js";
import { listAcpSessions, type AcpSessionListOptions, type AcpSessionListOutcome } from "../../shared/acp/session-list-query.js";
import { acquireOpenCodeStartup } from "./startup-gate.js";

export type OpencodeSessionListOptions = AcpSessionListOptions;
export type OpencodeSessionListOutcome = AcpSessionListOutcome;
export type { AcpNativeSession as OpencodeNativeSession } from "../../shared/acp/session-list-query.js";

async function listSessions(installation: AvailableInstallation, options?: OpencodeSessionListOptions): Promise<OpencodeSessionListOutcome> {
  const outcome = await listAcpSessions(installation, {
    args: ["acp"],
    acquireStartup: acquireOpenCodeStartup,
    requestTimeoutMs: 30_000,
  }, options, "OpenCode");
  return outcome;
}

/** List native OpenCode sessions through ACP `session/list`, without resuming them. */
export const experimentalOpencodeListSessions: (
  installation: AvailableInstallation,
  options?: OpencodeSessionListOptions,
) => Promise<OpencodeSessionListOutcome> = redactEnvQuery(listSessions);
