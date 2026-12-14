import { expect, test } from "vitest";
import type { Session } from "../../packages/oar/src/contracts/session.js";
import { promptAndWait } from "../../packages/oar/src/observe/turns.js";
import { answerPermission } from "../../packages/oar/src/shared/acp/client-app.js";
import { acpSession } from "../../packages/oar/src/shared/acp/session.js";
import { fixture as agent } from "../fixtures/acp-session-support.js";
import { fixture, launchId } from "../fixtures/acp-shared-support.js";

function expectExchange(session: Session, id: string, outcome: ReturnType<typeof answerPermission>["outcome"]): void {
  const records = session.records();
  const requests = records.filter(record => record.kind === "request").filter(record =>
    record.direction === "toApp" && record.body.kind === "native" && record.body.type === "session/request_permission");
  expect(requests.map(request => request.sessionId)).toEqual([id]);
  expect(requests[0]?.body).toMatchObject({ native: { sessionId: id } });
  const answers = records.filter(record => record.kind === "response").filter(record => record.requestId === requests[0]?.id);
  expect(answers.map(answer => [answer.sessionId, answer.body])).toEqual([[id, { kind: "answered", native: { outcome } }]]);
  const messages = records.flatMap(record => record.kind === "frame" && record.sessionId === id
    ? record.body.events.flatMap(event => event.kind === "text_delta" ? [event.text] : []) : []);
  // The isolated peer echoes just the selected ID. The shared peer echoes the entire reply.
  const echo = session.placement === "isolated"
    ? `permission:${outcome.outcome === "selected" ? outcome.optionId : "cancelled"}`
    : JSON.stringify({ outcome });
  expect(messages).toContain(echo);
}

test.for([true, false])("isolated ACP peer sees the recorded permission answer (inherit %s)", async inherit => {
  const open = acpSession({ args: [agent, "session"], capabilities: { queue: { durable: false }, attribution: "nested" } });
  const session = await open({ kind: "available", via: "executable", command: process.execPath },
    { cwd: process.cwd(), ...(inherit ? { nativePermissions: "inherit" } : {}) });
  try {
    expect(session.placement).toBe("isolated");
    expect(await promptAndWait(session, "permission")).toMatchObject({ kind: "ended", outcome: { kind: "completed" } });
    const optionId = inherit ? "reject" : "always";
    expectExchange(session, session.id, { outcome: "selected", optionId });
  } finally { await session.dispose(); }
});

test.for([true, false])("shared ACP routes permission policy to the root and its child (inherit first %s)", async inheritFirst => {
  const f = await fixture();
  const inherit = { nativePermissions: "inherit" } as const;
  const first = await f.open("first", inheritFirst ? inherit : {}, "shared");
  const second = await f.open("second", inheritFirst ? {} : inherit, "shared");
  expect(launchId(first)).toBe(launchId(second));
  const turns = await Promise.all([promptAndWait(first, "child"), promptAndWait(second, "permission")]);
  expect(turns).toMatchObject([
    { kind: "ended", outcome: { kind: "completed" } },
    { kind: "ended", outcome: { kind: "completed" } },
  ]);
  const child = `${first.id}-child`;
  expectExchange(first, child, inheritFirst ? { outcome: "cancelled" } : { outcome: "selected", optionId: `allow-${child}` });
  expectExchange(second, second.id, inheritFirst ? { outcome: "selected", optionId: `allow-${second.id}` } : { outcome: "cancelled" });
});

const grant = { optionId: "a", name: "Reject", kind: "allow_always" } as const;
const refuse = { optionId: "r", name: "No", kind: "reject_once" } as const;
const persist = { optionId: "p", name: "Never", kind: "reject_always" } as const;

test.for([
  [[grant, persist, refuse], "r"],
  [[refuse, grant], "r"],
  [[grant, persist], null],
  [[grant, { ...refuse, optionId: "a" }], null],
  [[{ ...refuse, optionId: " " }], null],
  [[], null],
] as const)("inherited ACP permissions choose only a unique one-time refusal from %j", ([options, optionId]) => {
  const request = { sessionId: "s", toolCall: { toolCallId: "call" }, options: [...options] };
  expect(answerPermission(request, "inherit")).toEqual({
    outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId },
  });
});
