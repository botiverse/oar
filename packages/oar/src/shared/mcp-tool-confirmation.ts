import { asRecord } from "./json.js";

export const MCP_ELICITATION = "mcpServer/elicitation/request";
export const MCP_ACTIONS = ["accept", "decline", "cancel"] as const;

/** Codex uses the same method for tool confirmations, input forms and URLs.
 * Only the marked empty form can be answered with a one-time decision. */
export function mcpToolConfirmation(type: string, body: unknown): { readonly toolName: string; readonly input: unknown } | null {
  if (type !== MCP_ELICITATION) { return null; }
  const form = asRecord(body);
  const { _meta: metadata } = form ?? {};
  const meta = asRecord(metadata);
  if (form?.mode !== "form" || meta?.codex_approval_kind !== "mcp_tool_call") { return null; }
  const schema = asRecord(form.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (schema?.type !== "object" || properties === null || Object.keys(properties).length > 0) { return null; }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length > 0)) { return null; }
  const server = form.serverName;
  const tool = meta.tool_name;
  if (typeof server !== "string" || server.trim() === "" || typeof tool !== "string" || tool.trim() === "") { return null; }
  return { toolName: `mcp__${server}__${tool}`, input: meta.tool_params };
}
