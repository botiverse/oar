import { UnsupportedOptionError } from "../../contracts/errors.js";
import type { SessionOptions } from "../../contracts/session.js";
import { runExecutable, type ExecutableRunner } from "../../shared/executable/run.js";
import { asRecord, type JsonRecord } from "../../shared/json.js";
import { addAgentPermissions, validateInlineContent, withInlineContent } from "./inline-prompt-config.js";
import { openedAgent } from "./prompt-config.js";
import { listOpenCodeAgents, openCodeQuery } from "./prompt-config-v2.js";

interface Rule { action: string; resource: string; effect: "ask" | "deny" | "allow" }

function rule(value: unknown): Rule {
  const item = asRecord(value);
  if (item === null || typeof item.action !== "string" || typeof item.resource !== "string"
    || (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") || Object.keys(item).length !== 3) {
    throw new UnsupportedOptionError("approvals", "Unrecognized OpenCode permission rule");
  }
  return { action: item.action, resource: item.resource, effect: item.effect };
}

function policies(entries: readonly unknown[]): Map<string, Rule[]> {
  const agents = new Map<string, Rule[]>();
  for (const entry of entries) {
    const agent = asRecord(entry);
    if (typeof agent?.id !== "string" || !agent.id || agents.has(agent.id) || !Array.isArray(agent.permissions)) {
      throw new UnsupportedOptionError("approvals", "OpenCode did not report unique agents with permissions");
    }
    agents.set(agent.id, agent.permissions.map(rule));
  }
  if (agents.size === 0) { throw new UnsupportedOptionError("approvals", "OpenCode reported no agents"); }
  return agents;
}

// OpenCode appends agent rules after global rules. Replay the resolved rules
// in order, retaining denies and asking for every previously allowed action.
function gated(rules: readonly Rule[]): Rule[] {
  return [{ action: "*", resource: "*", effect: "ask" }, ...rules.map((item): Rule => ({
    ...item, effect: item.effect === "allow" ? "ask" : item.effect,
  }))];
}

function confirmed(actual: readonly Rule[], expected: readonly Rule[]): boolean {
  return actual.some((item, index) => item.effect === "ask"
    && expected.every((entry, offset) => {
      const current = actual[index + offset];
      return current?.action === entry.action && current.resource === entry.resource && current.effect === entry.effect;
    }) && actual.slice(index + expected.length).every(entry => entry.effect === "deny"));
}

export async function prepareOpenCodeApprovals(command: string, options: SessionOptions, run: ExecutableRunner = runExecutable): Promise<{
  options: SessionOptions; verify: (response: JsonRecord) => void;
}> {
  if (options.approvals === undefined) { return { options, verify: () => {} }; }
  const existing = validateInlineContent(options, "approvals");
  const original = policies(await listOpenCodeAgents(command, options, run));
  let content = existing ?? "{}";
  for (const [id, rules] of original) { content = addAgentPermissions(content, id, gated(rules)); }
  const merged = withInlineContent(options, content);
  const actual = policies(await listOpenCodeAgents(command, merged, run));
  if (actual.size !== original.size || [...original].some(([id, rules]) => !confirmed(actual.get(id) ?? [], gated(rules)))) {
    throw new UnsupportedOptionError("approvals", "OpenCode did not confirm the approval rules for every agent");
  }
  // A saved project grant bypasses even an agent-level ask across processes.
  const grants = asRecord(await openCodeQuery(command, ["api", "GET", "/api/permission/saved"], merged, run))?.data;
  if (!Array.isArray(grants) || grants.length > 0) {
    throw new UnsupportedOptionError("approvals", "OpenCode requires a project with no saved permission grants");
  }
  return { options: merged, verify: response => {
    const id = openedAgent(response);
    if (typeof id !== "string" || !actual.has(id)) {
      throw new UnsupportedOptionError("approvals", "OpenCode opened on an unverified agent");
    }
  } };
}
