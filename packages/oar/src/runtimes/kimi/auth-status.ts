import { assertQueryTimeout } from "../../shared/executable/query.js";
import type { AvailableInstallation } from "../../contracts/installation.js";
import type { AuthStatus } from "../../contracts/login.js";
import { sessionEnvironment } from "../../shared/environment.js";
import { kimiRefreshSettled, startInKimiRefreshTurn } from "./refresh-settle.js";
import { queryAcpAuth, type AcpAuthQuery, type AcpAuthOptions } from "../../shared/acp/auth-query.js";

export type KimiAuthQuery = AcpAuthQuery;
const SOURCE = "kimi acp authenticate";

/** Native authenticate only checks readiness; it never drives terminal-auth or creates a session. */
export async function queryKimiAuth(command: string, method: "authenticate" | "logout", options: AcpAuthOptions): Promise<KimiAuthQuery> {
  const env = sessionEnvironment(options.env);
  const beforeStop = async (): Promise<void> => { await kimiRefreshSettled(env); };
  const start: AcpAuthOptions["start"] = async (signal, launch) => { const child = await startInKimiRefreshTurn(env, process.cwd(), signal, launch); return child; };
  const result = await queryAcpAuth(command, method === "authenticate" ? { method, methodId: "login" } : { method }, "Kimi", { beforeStop, start, ...options });
  return result;
}

/** The auth gate reads cached material; the whole ACP startup is not declared local-only. */
export async function readKimiAuthStatus(installation: AvailableInstallation, options: AcpAuthOptions = {}): Promise<AuthStatus> {
  if (installation.via !== "executable") {
    assertQueryTimeout(options.timeoutMs ?? 20_000);
    return { kind: "unknown", source: SOURCE, detail: "Kimi authentication requires an executable" };
  }
  const result = await queryKimiAuth(installation.command, "authenticate", options);
  if (result === "ok" || result === "auth_required") { return { kind: result === "ok" ? "logged_in" : "logged_out", source: SOURCE }; }
  const detail = result === "timed_out" ? "Kimi authentication query timed out"
    : (result === "unsupported" ? "This Kimi build does not expose the authentication check"
    : "Kimi authentication query failed");
  return { kind: "unknown", source: SOURCE, detail };
}

export const kimiAuthStatus = readKimiAuthStatus;
