import type { ApprovalPrompt, ApprovalOption } from "../contracts/approvals.js";
import { asRecord, asRecordList } from "../shared/json.js";

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/**
 * Read a native approval request without changing its option vocabulary.
 * ACP's `session/request_permission` and Muse MSP's `approval/request` are
 * supported shapes. Unknown request types return null so hosts can preserve
 * the native request body.
 */
export function approvalOf(type: string, body: unknown): ApprovalPrompt | null {
  const record = asRecord(body);
  if (type === "approval/request") {
    if (record === null) { return null; }
    const options: ApprovalOption[] = [];
    for (const option of asRecordList(record.availableChoices)) {
      const optionId = text(option.choiceId);
      const kind = text(option.decision);
      if (optionId === undefined || kind === undefined) { continue; }
      const label = text(option.label);
      options.push({ optionId, kind, ...(label === undefined ? {} : { label }) });
    }
    const subject = asRecord(record.subject);
    const title = text(subject?.command) ?? text(record.toolName) ?? text(record.itemId);
    const actionKind = text(subject?.kind);
    const toolName = text(record.toolName) ?? text(subject?.toolName);
    const toolCallId = text(record.toolCallId) ?? text(record.itemId);
    return {
      action: {
        ...(title === undefined ? {} : { title }),
        ...(actionKind === undefined ? {} : { kind: actionKind }),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(toolName === undefined ? {} : { toolName }),
        ...(record.rawArgs === undefined ? {} : { input: record.rawArgs }),
      },
      options,
    };
  }
  if (type !== "session/request_permission") { return null; }
  const toolCall = asRecord(record?.toolCall);
  if (record === null || toolCall === null) { return null; }
  const options: ApprovalOption[] = [];
  for (const option of asRecordList(record.options)) {
    const optionId = text(option.optionId);
    const kind = text(option.kind);
    if (optionId === undefined || kind === undefined) { continue; }
    const label = text(option.name);
    options.push({ optionId, kind, ...(label === undefined ? {} : { label }) });
  }
  const title = text(toolCall.title);
  const actionKind = text(toolCall.kind);
  const toolCallId = text(toolCall.toolCallId);
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP reserves _meta for vendor metadata.
  const meta = asRecord(toolCall._meta);
  const toolName = text(toolCall.name) ?? text(toolCall.toolName) ?? text(meta?.["codebuddy.ai/toolName"]) ?? text(meta?.toolName);
  return {
    action: {
      ...(title === undefined ? {} : { title }),
      ...(actionKind === undefined ? {} : { kind: actionKind }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(toolName === undefined ? {} : { toolName }),
      ...(toolCall.rawInput === undefined ? {} : { input: toolCall.rawInput }),
    },
    options,
  };
}
