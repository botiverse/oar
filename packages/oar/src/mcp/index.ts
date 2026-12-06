/**
 * Lightweight Node-only host-tool MCP server entry: exports `serveMcpTools`
 * and its types without loading any runtime adapter or native SDK.
 */
export { serveMcpTools } from "./serve-tools.js";
export type {
  HostTool,
  HostToolContent,
  HostToolResult,
  ServeMcpToolsOptions,
  ServedMcpTools,
} from "./serve-tools.js";
