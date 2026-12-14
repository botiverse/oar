import { setImmediate as settle } from "node:timers/promises";
import { expect, test } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { initialSessionView, reduceSessionView } from "../../packages/oar/src/observe/session-view.js";
import { initialConversation, reduceConversation } from "../../packages/oar/src/observe/conversation.js";
import { inputWait } from "../../packages/oar/src/observe/input-wait.js";
import { openFakeCursor } from "../fixtures/fake-cursor-sdk.js";
import { inputIdOf, withdraw } from "../fixtures/withdraw.js";

// The cursor agent takes one run at a time, so queued input is held by the
// adapter and sent when the run ends: until then it can be taken back.
// oxlint-disable-next-line eslint/max-statements -- one held queue, withdrawn, drained and asked again, in order.
test("a cursor input withdrawn before the run ends is never sent; the next held input still is", async () => {
  const { session, agent } = await openFakeCursor();
  const first = await session.prompt("first");
  const withdrawn = await session.queue("withdrawn");
  const kept = await session.queue("kept");
  expect(await withdraw(session, inputIdOf(withdrawn))).toBe("accepted");
  agent.latest().end("finished");
  await awaitTurnEnd(session, first.seq);
  await settle();
  expect(agent.runs.map((run) => run.message)).toEqual(["first", "kept"]);
  expect(await withdraw(session, inputIdOf(kept))).toBe("not_queued");
  expect(await withdraw(session, inputIdOf(withdrawn))).toBe("not_queued");
  expect(await withdraw(session, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")).toBe("not_queued");
  agent.latest().end("finished");
  await settle();
  expect(session.status().value.kind).toBe("idle");
  await session.dispose();
});

test("a queue while idle is sent at once; after dispose a withdraw is refused disposed", async () => {
  const { session, agent } = await openFakeCursor();
  const idle = await session.queue("idle");
  expect(await withdraw(session, inputIdOf(idle))).toBe("not_queued");
  expect(agent.runs.map((run) => run.message)).toEqual(["idle"]);
  const held = await session.queue("held");
  await session.dispose();
  const view = session.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  expect(view.messages.find(message => message.kind === "input" && message.input.input === "held")).toMatchObject({ kind: "input", input: { state: "dropped", reason: "never_sent" } });
  expect(await withdraw(session, inputIdOf(held))).toBe("disposed");
  expect(agent.runs.map((run) => run.message)).toEqual(["idle"]);
});

// oar#231: the cursor SDK runs in the host process, so its memory is the host's own.
test("a cursor session has no resources(): it has no process of its own", async () => {
  const { session } = await openFakeCursor();
  expect("resources" in session).toBe(false);
  await session.dispose();
});

// oxlint-disable-next-line eslint/max-statements -- Verify both dispose races in one lifecycle.
test("dispose and withdraw races preserve their distinct outcomes", async () => {
  const { session } = await openFakeCursor();
  await session.prompt("active");
  const withdrawn = await session.queue("withdrawn");
  await Promise.all([withdraw(session, inputIdOf(withdrawn)), session.dispose()]);
  const withdrawnWait = inputWait(0, inputIdOf(withdrawn));
  expect(session.records().map(record => withdrawnWait.read(record)).filter(outcome => outcome !== null)).toEqual([{ kind: "aborted" }]);
  const conversation = session.records().reduce((state, record) => reduceConversation(state, record, "stream"), initialConversation());
  expect([...conversation.inputs.values()].find(input => input.input === "withdrawn")).toMatchObject({ state: "withdrawn" });

  const other = await openFakeCursor();
  await other.session.prompt("active");
  const held = await other.session.queue("held");
  await Promise.all([other.session.queue("held"), other.session.dispose()]);
  const heldWait = inputWait(0, inputIdOf(held));
  expect(other.session.records().map(record => heldWait.read(record)).filter(outcome => outcome !== null)).toEqual([{ kind: "failed", failure: "unknown", reason: "the session ended before the adapter sent this queued input" }]);
  const view = other.session.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  expect(view.messages.find(message => message.kind === "input" && message.input.input === "held")).toMatchObject({ input: { state: "dropped", reason: "never_sent" } });
});
