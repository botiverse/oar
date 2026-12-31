/**
 * Node-only MCP helpers. Importing this entry loads no runtime adapter or native SDK.
 */
export { serveMcpTools } from "./serve-tools.js";
export type {
  HostTool,
  HostToolContent,
  HostToolResult,
  ServeMcpToolsOptions,
  ServedMcpTools,
} from "./serve-tools.js";
export { experimentalMcpElicitationServer, type McpElicitationServer, type McpElicitationServerOptions } from "./elicitation.js";
export type { McpElicitation, McpElicitationHandler, McpElicitationResult } from "../shared/mcp-elicitation.js";
