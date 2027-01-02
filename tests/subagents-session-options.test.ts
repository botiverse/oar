import { expect, test } from "vitest";
import { createSubagents, type SpawnSessionOptions } from "../packages/oar/src/agents/index.js";
import type { SessionOptions } from "../packages/oar/src/contracts/session.js";
import { scriptedRuntime } from "../packages/oar/src/testing/index.js";
import { crewOf, echo, registryOf } from "./fixtures/subagent-fixtures.js";

test("spawn.sessionOptions reach the child session", async () => {
  const opened: SessionOptions[] = [];
  const runtime = scriptedRuntime({
    id: "fake",
    turn: (turn) => {
      opened.push(turn.options);
      turn.say("done");
    },
  });
  const crew = createSubagents({ runtimes: registryOf(runtime), env: { CREW_ENV: "crew" } });
  try {
    const result = await crew.spawn({
      runtime: "fake",
      task: "work",
      name: "child",
      cwd: "/child",
      model: "model-x",
      env: { SPAWN_ENV: "spawn" },
      sessionOptions: {
        appendSystemPrompt: "role prompt",
        mcpServers: [{ name: "docs", command: "/bin/true" }],
        disallowedTools: ["mcp__docs__dangerous"],
        userConfiguration: { exclude: ["mcp", "instructions"] },
        approvals: "decline",
        name: "child display",
      },
    });
    expect(result.kind).toBe("spawned");
    await expect.poll(() => opened.length, { timeout: 5000 }).toBe(1);
    expect(opened[0]).toMatchObject({
      cwd: "/child",
      model: "model-x",
      appendSystemPrompt: "role prompt",
      mcpServers: [{ name: "docs", command: "/bin/true" }],
      disallowedTools: ["mcp__docs__dangerous"],
      userConfiguration: { exclude: ["mcp", "instructions"] },
      approvals: "decline",
      name: "child display",
      env: { CREW_ENV: "crew", SPAWN_ENV: "spawn", OAR_SUBAGENT_DEPTH: "1" },
    });
  } finally {
    await crew.close();
  }
});

test("explicit spawn fields win over the same fields in sessionOptions", async () => {
  let opened: SessionOptions | undefined = undefined;
  const runtime = scriptedRuntime({
    id: "fake",
    turn: (turn) => {
      opened = turn.options;
      turn.say("done");
    },
  });
  const crew = createSubagents({ runtimes: registryOf(runtime) });
  try {
    const extras = { cwd: "/ignored", model: "ignored-model" };
    const sessionOptions: SpawnSessionOptions = { appendSystemPrompt: "role prompt", ...extras };
    const result = await crew.spawn({
      runtime: "fake",
      task: "work",
      cwd: "/explicit",
      model: "explicit-model",
      sessionOptions,
    });
    expect(result.kind).toBe("spawned");
    await expect.poll(() => opened, { timeout: 5000 }).toMatchObject({
      cwd: "/explicit",
      model: "explicit-model",
      appendSystemPrompt: "role prompt",
    });
  } finally {
    await crew.close();
  }
});

test("a runtime refusal of a forwarded session option refuses the spawn", async () => {
  const crew = crewOf(echo);
  try {
    const result = await crew.spawn({ runtime: "fake", task: "work", sessionOptions: { fork: {} } });
    expect(result).toEqual({
      kind: "refused",
      code: "open_failed",
      reason: "a scripted runtime keeps no saved conversation to fork",
    });
  } finally {
    await crew.close();
  }
});
