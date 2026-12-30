import { MCP_ACTIONS, mcpToolConfirmation } from "../shared/mcp-tool-confirmation.js";
import type { ApprovalPrompt, ApprovalOption } from "../contracts/approvals.js";
import { asRecord, asRecordList, type JsonRecord } from "../shared/json.js";
import { isStreamJsonQuestionTool } from "../shared/user-question-prompt.js";

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

/** Claude's `can_use_tool` callback has a behavior allow/deny wire shape rather than a choice array. */
function claudeApproval(record: JsonRecord): ApprovalPrompt | null {
  const request = asRecord(record.request);
  if (request === null || isStreamJsonQuestionTool(request)) { return null; }
  const toolName = text(request.tool_name);
  const toolCallId = text(request.tool_use_id);
  const title = text(request.description) ?? toolName;
  return {
    action: {
      ...(title === undefined ? {} : { title }),
      ...(toolName === undefined ? {} : { toolName }),
      kind: "tool",
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(request.input === undefined ? {} : { input: request.input }),
    },
    options: [
      { optionId: "allow", kind: "allow" },
      { optionId: "deny", kind: "deny" },
    ],
  };
}

/** Kimi KAP sends a pending interaction over WebSocket and accepts one native decision. */
function kimiKapApproval(record: JsonRecord): ApprovalPrompt | null {
  const request = asRecord(record.request);
  const tool = asRecord(record.tool_call) ?? asRecord(record.toolCall);
  const toolCallId = text(record.tool_call_id) ?? text(record.toolCallId) ?? text(tool?.id) ?? text(tool?.tool_call_id);
  const requestToolCallId = text(request?.tool_call_id);
  const requestToolName = text(request?.tool_name);
  const requestAction = text(request?.action);
  const toolName = requestToolName ?? text(record.tool_name) ?? text(record.toolName) ?? text(tool?.name) ?? text(tool?.tool_name);
  const resolvedToolCallId = toolCallId ?? requestToolCallId;
  const title = requestAction ?? text(record.title) ?? text(record.description) ?? toolName ?? resolvedToolCallId;
  const input = request?.tool_input_display ?? record.input ?? record.arguments ?? record.tool_input ?? tool?.input ?? tool?.arguments;
  return {
    action: {
      ...(title === undefined ? {} : { title }),
      kind: "tool",
      ...(resolvedToolCallId === undefined ? {} : { toolCallId: resolvedToolCallId }),
      ...(toolName === undefined ? {} : { toolName }),
      ...(input === undefined ? {} : { input }),
    },
    // Keep KAP's native option vocabulary. There is no persistent grant choice.
    options: [
      { optionId: "approved", kind: "approved" },
      { optionId: "rejected", kind: "rejected" },
      { optionId: "cancelled", kind: "cancelled" },
    ],
  };
}

/** Project the closed MSP ApprovalSubject union into a useful host title. */
export function approvalSubjectText(subject: unknown): string | undefined {
  const record = asRecord(subject);
  if (record === null) { return undefined; }
  const kind = text(record.kind);
  if (kind === "shell") { return text(record.command); }
  if (kind === "fileAccess") {
    const access = text(record.access);
    const path = text(record.path);
    return [access, path].filter((value): value is string => value !== undefined).join(" ") || undefined;
  }
  if (kind === "network") {
    const protocol = text(record.protocol);
    const host = text(record.host);
    const port = typeof record.port === "number" && Number.isSafeInteger(record.port) ? String(record.port) : text(record.port);
    const authority = [host, port].filter((value): value is string => value !== undefined).join(":");
    return [protocol, authority].filter((value): value is string => value !== undefined && value !== "").join("://") || undefined;
  }
  if (kind === "unixSocket") { return text(record.path); }
  if (kind === "process") { return text(record.target); }
  return text(record.command) ?? text(record.path) ?? text(record.toolName) ?? text(record.itemId);
}

const CODEX_DECISION_ORDER = ["accept", "acceptForSession", "decline", "cancel"] as const;

function codexOptions(offered: readonly unknown[] = CODEX_DECISION_ORDER): ApprovalOption[] {
  const options: ApprovalOption[] = [];
  const seen = new Set<string>();
  for (const entry of offered) {
    const decision = text(entry);
    if (decision === undefined || seen.has(decision)) { continue; }
    seen.add(decision);
    options.push({ optionId: decision, kind: decision });
  }
  return options;
}

function codexApproval(type: string, record: Record<string, unknown>): ApprovalPrompt | null {
  const confirmation = mcpToolConfirmation(type, record);
  if (confirmation !== null) {
    return {
      action: { kind: "tool", title: text(record.message) ?? confirmation.toolName, ...confirmation },
      options: codexOptions(MCP_ACTIONS),
    };
  }
  if (type === "item/commandExecution/requestApproval") {
    const title = text(record.command) ?? text(record.reason) ?? text(record.itemId);
    const actionKind = text(record.kind) ?? "command";
    const itemId = text(record.itemId);
    const offered = Array.isArray(record.availableDecisions) ? record.availableDecisions : CODEX_DECISION_ORDER;
    return {
      action: {
        ...(title === undefined ? {} : { title }),
        kind: actionKind,
        ...(itemId === undefined ? {} : { toolCallId: itemId }),
        input: record,
      },
      options: codexOptions(offered),
    };
  }
  if (type === "item/fileChange/requestApproval") {
    const title = text(record.reason) ?? text(record.grantRoot) ?? text(record.itemId);
    const itemId = text(record.itemId);
    return {
      action: {
        ...(title === undefined ? {} : { title }),
        kind: "fileChange",
        ...(itemId === undefined ? {} : { toolCallId: itemId }),
        input: record,
      },
      options: codexOptions(),
    };
  }
  if (type === "item/permissions/requestApproval") {
    const title = text(record.reason) ?? text(record.itemId);
    const itemId = text(record.itemId);
    return {
      action: {
        ...(title === undefined ? {} : { title }),
        kind: "permissions",
        ...(itemId === undefined ? {} : { toolCallId: itemId }),
        input: record.permissions ?? record,
      },
      options: [],
    };
  }
  return null;
}

/** Droid can ask for one decision covering several tool calls in the same request. */
function factoryApproval(record: JsonRecord): ApprovalPrompt | null {
  const params = asRecord(record.params);
  if (params === null || !Array.isArray(params.toolUses) || params.toolUses.length === 0) { return null; }
  const options: ApprovalOption[] = [];
  for (const option of asRecordList(params.options)) {
    const value = text(option.value);
    if (value === undefined) { continue; }
    const label = text(option.label);
    options.push({ optionId: value, kind: value, ...(label === undefined ? {} : { label }) });
  }
  const calls = asRecordList(params.toolUses);
  const titles = calls.flatMap(entry => {
    const tool = asRecord(entry.toolUse);
    return text(asRecord(entry.details)?.fullCommand) ?? text(asRecord(tool?.input)?.command) ?? text(tool?.name) ?? [];
  });
  if (titles.length !== params.toolUses.length) { return null; }
  const title = titles.join("\n");
  const [first] = calls;
  if (calls.length > 1) { return { action: { title, input: params.toolUses }, options }; }
  const tool = asRecord(first?.toolUse);
  if (tool === null) { return null; }
  const toolName = text(tool.name);
  const toolCallId = text(tool.id);
  const kind = text(first?.confirmationType);
  return {
    action: {
      title,
      ...(kind === undefined ? {} : { kind }),
      ...(toolName === undefined ? {} : { toolName }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(tool.input === undefined ? {} : { input: tool.input }),
    },
    options,
  };
}

/**
 * Read a native approval request without changing its option vocabulary.
 * ACP's `session/request_permission`, Muse MSP's `approval/request`, Kimi
 * KAP's `interaction/approval`, Factory's `droid.request_permission` and codex's app-server requests are
 * supported shapes. Unknown request
 * types return null so hosts can preserve the native request body.
 */
export function approvalOf(type: string, body: unknown): ApprovalPrompt | null {
  const record = asRecord(body);
  if (type === "can_use_tool") { return record === null ? null : claudeApproval(record); }
  if (type === "droid.request_permission") { return record === null ? null : factoryApproval(record); }
  if (type === "interaction/approval") { return record === null ? null : kimiKapApproval(record); }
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
    const title = approvalSubjectText(subject) ?? text(record.toolName) ?? text(record.itemId);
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
  if (type !== "session/request_permission") {
    return record === null ? null : codexApproval(type, record);
  }
  if (record === null) { return null; }
  const toolCall = asRecord(record.toolCall);
  if (toolCall === null) { return null; }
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
