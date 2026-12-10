import type { FailureClass } from "../../contracts/session.js";
import { acpErrorReason, rpcErrorCode, type AcpFailureReader } from "../../shared/acp/failure.js";
import { classifyFailure, failureFromStatus } from "../../shared/failure-class.js";

/*
 * oi 0.1.22 answers a failed turn with JSON-RPC -32603 and its own words as
 * the message (src/rpc.zig `turnDone`). A provider's HTTP error reads
 * `HTTP <status>: <message>`, where the message is the provider's error
 * message, not its body (src/transport.zig `errorMessage`); probed
 * 2026-12-10 against a scripted provider.
 */
const PROVIDER_STATUS = /^HTTP (?<status>\d{3}): (?<message>[\s\S]*)$/u;
const INTERNAL_ERROR = -32_603;
/** Classes the provider's message can name more precisely than its status. */
const NAMED_BY_MESSAGE: ReadonlySet<FailureClass> = new Set(["input_too_large", "quota", "billing"]);

/** A failed oi turn: the provider's status and class when oi reports them, else oi's words. */
export const oiFailureOutcome: AcpFailureReader = (error) => {
  if (rpcErrorCode(error) !== INTERNAL_ERROR) { return null; }
  const reason = acpErrorReason(error);
  const provider = PROVIDER_STATUS.exec(reason)?.groups;
  if (provider?.status === undefined) { return { kind: "failed", reason, failure: classifyFailure(reason) }; }
  const status = Number(provider.status);
  const named = classifyFailure(provider.message ?? "");
  if (status === 401) { return { kind: "failed", reason, failure: "auth", status }; }
  return { kind: "failed", reason, failure: NAMED_BY_MESSAGE.has(named) ? named : failureFromStatus(status), status };
};
