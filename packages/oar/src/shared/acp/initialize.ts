/* oxlint-disable typescript/promise-function-async -- SDK request callbacks return the native promise. */
import { methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { SessionOptions } from "../../contracts/session.js";
import { asRecord, type JsonRecord } from "../json.js";
import type { AcpOpenObserver, AcpSessionProfile } from "./profile.js";
import { openDeadline, type OpenSteps } from "./open-steps.js";
import type { AcpProcess } from "./process.js";

export type AcpInitializeProfile = Pick<AcpSessionProfile, "initializeMeta" | "clientCapabilitiesMeta" | "initializeTimeoutMs" | "requestTimeoutMs" | "selectAuthMethod">;
export interface AcpInitializeBudget { readonly timeoutMs: number }

export async function initializeAcpConnection(
  process: AcpProcess,
  profile: AcpInitializeProfile,
  options: SessionOptions,
  observe: AcpOpenObserver,
  startedAt?: number, steps?: OpenSteps, budget?: AcpInitializeBudget,
): Promise<JsonRecord> {
  const timeout = (fallback: number): number => budget?.timeoutMs ?? fallback;
  const meta = profile.initializeMeta?.(options);
  const capabilitiesMeta = profile.clientCapabilitiesMeta?.(options);
  const method = methods.agent.initialize;
  const initialized = await openDeadline(
    process,
    method,
    timeout(profile.initializeTimeoutMs ?? 60_000),
    (requestOptions) => process.connection.agent.request(method, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
        ...(capabilitiesMeta === undefined ? {} : { _meta: capabilitiesMeta }),
      },
      clientInfo: { name: "oar", version: "0.0.0" },
      ...(meta === undefined ? {} : { _meta: meta }),
    }, requestOptions),
    { startedAt, steps },
  );
  const response = asRecord(initialized);
  if (response === null) { throw new TypeError(`ACP ${method} returned a non-object response`); }
  observe({ method, response });
  const authMethod = profile.selectAuthMethod?.(response);
  if (authMethod !== undefined) {
    const authenticate = methods.agent.authenticate;
    const authenticated = await openDeadline(
      process,
      authenticate,
      timeout(profile.requestTimeoutMs ?? 15_000),
      (requestOptions) => process.connection.agent.request(
        authenticate,
        { methodId: authMethod },
        requestOptions,
      ),
      { steps, ...(budget === undefined ? {} : { startedAt }) },
    );
    observe({ method: authenticate, response: asRecord(authenticated) ?? {} });
  }
  return response;
}
