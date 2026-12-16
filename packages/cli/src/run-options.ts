import { readFileSync } from "node:fs";
import type { McpServer, SessionOptions } from "@botiverse/oar";

export interface RunInputFlags {
  readonly mcpConfig?: string;
  readonly systemPrompt?: string;
  readonly systemPromptFile?: string;
  readonly appendSystemPrompt?: string;
  readonly appendSystemPromptFile?: string;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringMap(value: unknown): boolean {
  return object(value) && Object.values(value).every((item) => typeof item === "string");
}

const stdioKeys = new Set(["name", "command", "args", "env"]);
const httpKeys = new Set(["name", "type", "url", "headers", "origin"]);

function server(value: unknown): value is McpServer {
  if (!object(value) || typeof value.name !== "string") {
    return false;
  }
  // Ignoring an unknown field such as enabled: false can start a disabled server.
  const keys = value.type === "http" ? httpKeys : stdioKeys;
  if (Object.keys(value).some((key) => !keys.has(key))) {
    throw new Error("--mcp-config: unsupported field for the selected MCP transport");
  }
  if (value.type === "http") {
    return typeof value.url === "string"
      && (value.headers === undefined || stringMap(value.headers))
      && (value.origin === undefined || value.origin === "serveMcpTools");
  }
  return value.type === undefined && typeof value.command === "string"
    && (value.args === undefined || (Array.isArray(value.args) && value.args.every((arg: unknown) => typeof arg === "string")))
    && (value.env === undefined || stringMap(value.env));
}

function parseConfig(contents: string): unknown {
  try {
    const parsed: unknown = JSON.parse(contents);
    return parsed;
  } catch {
    // SyntaxError messages can include credentials from the input.
    throw new Error("--mcp-config: invalid JSON");
  }
}

function readServers(file: string): McpServer[] {
  const parsed = parseConfig(readFileSync(file, "utf8"));
  const servers: unknown = object(parsed) ? parsed.mcpServers : parsed;
  if (!Array.isArray(servers) || !servers.every((entry: unknown) => server(entry))) {
    throw new Error("--mcp-config: expected an array of OAR stdio or HTTP servers, optionally under mcpServers");
  }
  return servers;
}

export function readRunInputs(flags: RunInputFlags): Pick<SessionOptions, "mcpServers" | "systemPrompt" | "appendSystemPrompt"> {
  const base = flags.systemPromptFile === undefined ? flags.systemPrompt : readFileSync(flags.systemPromptFile, "utf8");
  const append = flags.appendSystemPromptFile === undefined ? flags.appendSystemPrompt : readFileSync(flags.appendSystemPromptFile, "utf8");
  return {
    ...(flags.mcpConfig === undefined ? {} : { mcpServers: readServers(flags.mcpConfig) }),
    ...(base === undefined ? {} : { systemPrompt: base }),
    ...(append === undefined ? {} : { appendSystemPrompt: append }),
  };
}
