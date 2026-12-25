import { asRecord, parseJson, type JsonRecord } from "../../packages/oar/src/shared/json.js";
import type { Session, SessionOptions } from "../../packages/oar/src/contracts/session.js";
import { codexSession } from "../../packages/oar/src/runtimes/codex/session.js";
import { fakeLineProcess, type FakeLineProcess } from "./fake-line-process.js";
import { vi } from "vitest";

const spawnLineProcess = vi.hoisted(() => vi.fn());
vi.mock("../../packages/oar/src/shared/executable/index.js", () => ({ spawnLineProcess }));
const installation = { kind: "available", via: "executable", command: "codex", version: "0.177.4" } as const;

interface Opened {
  readonly session: Session;
  readonly child: FakeLineProcess;
  readonly replies: JsonRecord[];
  readonly requests: JsonRecord[];
  readonly args: readonly string[];
}

export async function open(approvals?: SessionOptions["approvals"], extra: Partial<SessionOptions> = {}): Promise<Opened> {
  const replies: JsonRecord[] = [];
  const requests: JsonRecord[] = [];
  let args: readonly string[] = [];
  const child = fakeLineProcess((line, fake) => {
    const message = asRecord(parseJson(line));
    if (message?.id === undefined) { return; }
    if (message.method === undefined) { replies.push(message); return; }
    requests.push(message);
    fake.emit(`${JSON.stringify({ id: message.id, result: message.method === "thread/start" ? { thread: { id: "thread" } } : {} })}\n`);
  });
  spawnLineProcess.mockImplementation((_command: string, given: readonly string[]) => { args = given; return child; });
  const session = await codexSession(installation, { cwd: "/work", ...(approvals === undefined ? {} : { approvals }), ...extra });
  return { session, child, replies, requests, args };
}

export const approvalParams = (overrides: Record<string, unknown> = {}): JsonRecord => ({
  threadId: "thread", turnId: "turn", itemId: "item-1", command: "rm -rf build", cwd: "/work",
  availableDecisions: ["accept", "acceptForSession", "decline", "cancel"], ...overrides,
});

export const ask = (child: FakeLineProcess, id: number, request: { readonly method?: string; readonly params?: JsonRecord } = {}): void => {
  child.emit(`${JSON.stringify({
    id,
    method: request.method ?? "item/commandExecution/requestApproval",
    params: request.params ?? approvalParams(),
  })}\n`);
};
