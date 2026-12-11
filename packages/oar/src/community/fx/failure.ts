import type { RawEvent, TokenTotals, TurnOutcome } from "../../contracts/session.js";
import { classifyFailure, failureFromErrorBody, failureFromStatus } from "../../shared/failure-class.js";
import { asNumber, asRecord, type JsonRecord } from "../../shared/json.js";

/*
 * How fx 0.0.20 ends a turn it could not finish (src/acp/prompt.zig,
 * `finalizeTurn`, `pushHttpError`; probed 2026-12-10 against a scripted
 * provider): a failed turn fx leaves out of its history answers the prompt
 * with `stopReason: "refusal"`, which ACP drops from the next prompt, after
 * one agent message that says why. A provider's HTTP error reads
 * `HTTP <status>: <body>`; a content-filter block reads the constant below.
 * The generic ACP reading of `refusal` is the model declining, which is
 * right only for the content filter.
 */
const CONTENT_FILTER = "Blocked by the content filter. Change your request and send it again.";
const PROVIDER_STATUS = /^HTTP (?<status>\d{3})(?:: (?<body>[\s\S]*))?$/u;
const NO_REASON = "fx ended the turn as failed and left it out of the session history";

/** The text of the turn's last agent message, when nothing but metadata followed it. */
function lastAgentMessage(records: readonly RawEvent[]): string | null {
  let id: string | undefined = undefined;
  let text = "";
  for (const record of records) {
    if (record.kind !== "frame") { continue; }
    const { type, events } = record.body;
    if (type === "tool_call" || type === "tool_call_update" || type === "agent_thought_chunk") { id = undefined; text = ""; continue; }
    if (type !== "agent_message_chunk") { continue; }
    // The shared ACP projection reads no message id; fx sends one on every chunk.
    const messageId = asRecord(asRecord(record.body.native)?.update)?.messageId;
    const current = typeof messageId === "string" ? messageId : undefined;
    if (current !== id) { id = current; text = ""; }
    for (const event of events) {
      if (event.kind === "text_delta") { text += event.text; }
    }
  }
  return text.trim() === "" ? null : text.trim();
}

/** A `refusal` answer as fx means it: a failed turn, classified from fx's own last message. */
export function fxPromptOutcome(response: JsonRecord, turnRecords: () => readonly RawEvent[]): TurnOutcome | null {
  if (response.stopReason !== "refusal") { return null; }
  const reason = lastAgentMessage(turnRecords()) ?? NO_REASON;
  if (reason === CONTENT_FILTER) { return { kind: "failed", failure: "model_refused", reason }; }
  const provider = PROVIDER_STATUS.exec(reason)?.groups;
  if (provider?.status === undefined) { return { kind: "failed", failure: reason === NO_REASON ? "unknown" : classifyFailure(reason), reason }; }
  const status = Number(provider.status);
  const failure = status === 401 ? "auth" : failureFromErrorBody(provider.body ?? "") ?? failureFromStatus(status);
  return { kind: "failed", failure, reason, status };
}

/** A count that is part of `of`, or null when absent or out of range. */
function part(value: unknown, of: number): number | null {
  const count = asNumber(value);
  return count !== null && count >= 0 && count <= of ? count : null;
}

/**
 * fx answers each prompt with the tokens of every model call it made for it
 * (`writePromptResponseWithUsage`): `inputTokens` already counts cache reads
 * and writes (each gateway protocol adds them in), and `outputTokens` counts
 * reasoning. There is no `totalTokens`.
 */
export function fxPromptTokenUsage(response: JsonRecord): TokenTotals | null {
  const usage = asRecord(response.usage);
  const input = asNumber(usage?.inputTokens);
  const output = asNumber(usage?.outputTokens);
  if (input === null || output === null || input < 0 || output < 0) { return null; }
  const cacheRead = part(usage?.cacheReadTokens, input);
  const cacheWrite = part(usage?.cacheWriteTokens, input);
  const reasoning = part(usage?.reasoningTokens, output);
  return {
    input, output,
    ...(cacheRead === null ? {} : { cacheRead }),
    ...(cacheWrite === null ? {} : { cacheWrite }),
    ...(reasoning === null ? {} : { reasoning }),
  };
}
