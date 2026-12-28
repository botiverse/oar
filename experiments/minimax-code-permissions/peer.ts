/** A raw ACP client. No OAR runtime, approval policy or launch profile participates. */
/* oxlint-disable typescript/promise-function-async -- The SDK deadline callback returns its request promise directly. */
import assert from "node:assert/strict";
import path from "node:path";
import { createAcpClient, methods, startAcpProcess, withAcpDeadline, type AcpProcess } from "../../packages/oar/src/shared/acp/process.js";
import { asRecord, asRecordList, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import { PermissionTrace } from "./trace.js";

export type Decision = "allow-once" | "deny" | "cancelled" | "abort" | "allow-always";
export interface Home {
  readonly command: string;
  readonly data: string;
  readonly cwd: string;
}
export interface Attempt {
  readonly marker: string;
  readonly decision: Decision;
}
export interface Opening {
  readonly resume: string | undefined;
  readonly ask: boolean;
}
export interface Observation {
  readonly requests: number;
  readonly stopReason: string;
  readonly wire: readonly string[];
}

function environment(data: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:path|systemroot|windir|comspec|pathext|lang|lc_all|temp|tmp|tmpdir)$/iu.test(key)));
  return {
    ...inherited, MINIMAX_DATA_DIR: data, HOME: data, USERPROFILE: data,
    LOCALAPPDATA: path.join(data, "local"), APPDATA: path.join(data, "roaming"),
    XDG_CONFIG_HOME: path.join(data, "config"), XDG_DATA_HOME: path.join(data, "share"),
  };
}

function request(native: AcpProcess, method: string, params: JsonRecord): Promise<unknown> {
  return withAcpDeadline(native, method, 60_000,
    options => native.connection.agent.request(method, params, options));
}

function mode(response: unknown): string {
  const matches = asRecordList(asRecord(response)?.configOptions).filter(row => row.id === "permissionMode");
  const [choice] = matches;
  assert.ok(matches.length === 1 && choice?.type === "select" && choice.category === "_permission", "missing permission selector");
  // oxlint-disable-next-line eslint/no-underscore-dangle -- ACP reserves _meta for protocol extensions.
  assert.equal(asRecord(choice._meta)?.["minimax-code/scope"], "process");
  assert.equal(asRecordList(choice.options).filter(entry => entry.value === "default").length, 1);
  assert.ok(typeof choice.currentValue === "string");
  return choice.currentValue;
}

async function open(native: AcpProcess, cwd: string, { resume, ask }: Opening): Promise<string> {
  await request(native, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "oar-scope-probe", version: "1" } });
  const opened = await request(native, resume === undefined ? "session/new" : "session/resume", {
    cwd, mcpServers: [], ...(resume === undefined ? {} : { sessionId: resume }),
  });
  const id = asRecord(opened)?.sessionId ?? resume;
  assert.ok(typeof id === "string" && /^[a-zA-Z0-9_-]+$/u.test(id), "unexpected session ID");
  if (resume !== undefined) { assert.equal(id, resume); }
  assert.equal(mode(opened), "bypassPermissions", "saved profile must start in full access");
  if (ask) {
    const applied = await request(native, "session/set_config_option", {
      sessionId: id, configId: "permissionMode", value: "default",
    });
    assert.equal(mode(applied), "default");
  }
  return id;
}

export function markerPath(marker: string): string {
  assert.match(marker, /^[A-Z_]+$/u);
  return `.git/${marker}.txt`;
}

export async function withPeer<T>(
  home: Home, opening: Opening,
  run: (id: string, prompt: (attempt: Attempt) => Promise<Observation>) => Promise<T>,
): Promise<T> {
  let active: { id: string; attempt: Attempt; requests: number } | undefined = undefined;
  let invalid = false;
  const trace = new PermissionTrace();
  const app = createAcpClient({ name: "oar-scope-probe" })
    .onNotification(methods.client.session.update, () => {})
    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
      const input = asRecord(params.toolCall.rawInput);
      const current = active;
      if (!current || params.sessionId !== current.id || current.requests !== 0 ||
          params.toolCall.name !== "write" || input?.path !== markerPath(current.attempt.marker) ||
          input.content !== current.attempt.marker) {
        invalid = true;
        return { outcome: { outcome: "cancelled" as const } };
      }
      current.requests += 1;
      const { decision } = current.attempt;
      if (decision === "abort") {
        await native.connection.agent.notify(methods.agent.session.cancel, { sessionId: current.id });
      }
      if (decision === "abort" || decision === "cancelled") {
        return { outcome: { outcome: "cancelled" as const } };
      }
      const offered = params.options.filter(option => option.optionId === decision);
      const kind = { deny: "reject_once", "allow-once": "allow_once", "allow-always": "allow_always" }[decision];
      if (offered.length !== 1 || offered[0]?.kind !== kind) {
        invalid = true;
        return { outcome: { outcome: "cancelled" as const } };
      }
      return { outcome: { outcome: "selected" as const, optionId: decision } };
    });
  const native = startAcpProcess(home.command, ["acp"], app, {
    cwd: home.cwd, env: environment(home.data),
    incoming: message => { trace.incoming(message); return message; },
    outgoing: message => { trace.outgoing(message); },
  });
  try {
    const id = await open(native, home.cwd, opening);
    const result = await run(id, async attempt => {
      active = { id, attempt, requests: 0 };
      const answer = await request(native, "session/prompt", {
        sessionId: id, prompt: [{ type: "text", text: `MARK_${attempt.marker}` }],
      });
      assert.ok(!invalid, "unexpected permission or mismatched tool input");
      const stopReason = asRecord(answer)?.stopReason;
      assert.ok(typeof stopReason === "string");
      const { requests } = active;
      active = undefined;
      return { requests, stopReason, wire: trace.snapshot() };
    });
    return result;
  } finally {
    native.kill();
    await native.exited;
  }
}
