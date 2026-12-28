import { describe, expect, test } from "vitest";
import { antigravityEchoFixtureForVersion } from "../../sea-trial/vendor/support/antigravity-echo.js";

describe("antigravityEchoFixtureForVersion", () => {
  test("uses direct session tool names below 1.5.26 and call_mcp_tool for user servers", () => {
    const fixture = antigravityEchoFixtureForVersion("1.5.25");
    expect(fixture.toolTurn).toEqual({});
    expect(fixture.reported).toEqual(["mcp_echo_echo", "mcp_remote_echo"]);
    expect(fixture.call("echo", "session-marker")).toEqual({
      name: "mcp_echo_echo",
      arguments: { text: "session-marker", toolSummary: "Echo the text" },
    });
    expect(fixture.call("userecho", "user-marker")).toEqual({
      name: "call_mcp_tool",
      arguments: { ServerName: "userecho", ToolName: "echo", Arguments: { text: "user-marker" } },
    });
  });

  test("dispatches every server through call_mcp_tool with stop finishReason from 1.5.26 onward", () => {
    for (const version of ["1.5.26", "1.6.1", "1.6.4"]) {
      const fixture = antigravityEchoFixtureForVersion(version);
      expect(fixture.toolTurn).toEqual({ finishReason: "stop" });
      expect(fixture.reported).toEqual(["call_mcp_tool", "call_mcp_tool"]);
      expect(fixture.call("echo", "session-marker")).toEqual({
        name: "call_mcp_tool",
        arguments: { ServerName: "echo", ToolName: "echo", Arguments: { text: "session-marker" } },
      });
      expect(fixture.call("userecho", "user-marker")).toEqual({
        name: "call_mcp_tool",
        arguments: { ServerName: "userecho", ToolName: "echo", Arguments: { text: "user-marker" } },
      });
    }
  });
});
