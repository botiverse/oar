import assert from "node:assert/strict";
import { antigravityRuntime } from "../../../packages/oar/src/runtimes/antigravity/index.js";
import { versionAtLeast } from "../../../packages/oar/src/shared/update.js";
import type { EchoCall, EchoToolTurn } from "./echo-mcp.js";

const dispatch: EchoCall = (server, text) => ({
  name: "call_mcp_tool",
  arguments: { ServerName: server, ToolName: "echo", Arguments: { text } },
});

/** The ACP suite also loads for other runtimes. Only probe agy for its own cases. */
async function dispatchesSessionServers(): Promise<boolean> {
  if (process.env.OAR_TEST !== "antigravity-aimock") { return false; }
  const installation = await antigravityRuntime.installation();
  assert.ok(installation.kind === "available" && installation.via === "executable", "MCP fixtures require the agy executable");
  const { version } = installation;
  assert.ok(version !== undefined && /^\d+\.\d+\.\d+$/u.test(version), "MCP fixtures require the native agy version");
  return versionAtLeast(version, "1.5.26");
}

/**
 * From 1.5.26 agy dispatches every MCP call and runs it only on a "stop" finish.
 * Earlier versions dispatch only the user's own server and require toolSummary
 * on direct calls to session servers.
 */
export async function antigravityEchoFixture(): Promise<{
  readonly call: EchoCall;
  readonly toolTurn: EchoToolTurn;
  readonly reported: readonly [string, string];
}> {
  if (await dispatchesSessionServers()) {
    return { call: dispatch, toolTurn: { finishReason: "stop" }, reported: ["call_mcp_tool", "call_mcp_tool"] };
  }
  return {
    call: (server, text) => server === "userecho"
      ? dispatch(server, text)
      : { name: `mcp_${server}_echo`, arguments: { text, toolSummary: "Echo the text" } },
    toolTurn: {},
    reported: ["mcp_echo_echo", "mcp_remote_echo"],
  };
}
