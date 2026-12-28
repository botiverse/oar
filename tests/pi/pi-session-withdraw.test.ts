/* oxlint-disable eslint/max-classes-per-file -- one stand-in. */
import type { PromptOptions } from "@earendil-works/pi-coding-agent";
import { setImmediate as settle } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { awaitTurnEnd } from "../../packages/oar/src/observe/turns.js";
import { initialSessionView, reduceSessionView } from "../../packages/oar/src/observe/session-view.js";
import { initialConversation, reduceConversation } from "../../packages/oar/src/observe/conversation.js";
import { inputWait } from "../../packages/oar/src/observe/input-wait.js";
import { piSession } from "../../packages/oar/src/runtimes/pi/session.js";
import { inputIdOf, withdraw } from "../fixtures/withdraw.js";

/**
 * A stand-in for the slice of pi's AgentSession (SDK 1.5.0) the adapter
 * drives: `prompt` starts a run (`agent_start`) that lasts until the test
 * ends it with pi's own `agent_end` then `agent_settled`.
 */
class FakePiSession {
  readonly sessionId = "pi-session-1";
  readonly thinkingLevel = "off";
  readonly model = undefined;
  readonly extensionRunner = { emit: async (): Promise<void> => {} };
  readonly prompts: string[] = [];
  deferStart = false;
  isStreaming = false;
  private readonly listeners: ((event: unknown) => void)[] = [];
  private finish: (() => void) | null = null;
  private preflight: PromptOptions["preflightResult"];

  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.push(listener);
    return () => {};
  }

  getContextUsage(): undefined {
    return undefined;
  }

  getActiveToolNames(): string[] {
    return [];
  }

  async prompt(input: string, options?: PromptOptions): Promise<void> {
    this.preflight = options?.preflightResult;
    this.prompts.push(input);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.finish = resolve;
    if (!this.deferStart) { this.begin(); }
    await promise;
  }

  begin(): void {
    this.preflight?.("started");
    this.preflight = undefined;
    this.isStreaming = true;
    this.emit({ type: "agent_start" });
  }

  /** pi ends the run: `agent_end`, then `agent_settled`, the turn's end. */
  end(aborted = false): void {
    const { finish } = this;
    if (finish === null) {
      return;
    }
    this.finish = null;
    this.isStreaming = false;
    this.emit({ type: "agent_end", messages: [] });
    this.emit({ type: "agent_settled", aborted });
    finish();
  }

  async abort(): Promise<void> {
    this.end(true);
  }

  dispose(): void {}

  async bindExtensions(): Promise<void> {}

  async compact(): Promise<void> { this.emit({ type: "compaction_start", reason: "manual" }); }

  emit(event: unknown): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

const holder = vi.hoisted(() => {
  const opened: { current: FakePiSession | null } = { current: null };
  return opened;
});
vi.mock("../../packages/oar/src/runtimes/pi/open.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openPiAgentSession: async () => {
    await Promise.resolve();
    holder.current = new FakePiSession();
    return holder.current;
  },
}));

async function open(): Promise<{ session: Awaited<ReturnType<typeof piSession>>; pi: FakePiSession }> {
  const session = await piSession({ kind: "available", via: "bundled" }, { cwd: process.cwd() });
  const pi = holder.current;
  expect(pi).not.toBeNull();
  return { session, pi: pi ?? new FakePiSession() };
}

// pi's native followUp would continue the running turn, so OAR holds queued
// input itself and prompts the next one when pi settles: until then it can
// be taken back.
// oxlint-disable-next-line eslint/max-statements -- one held queue, withdrawn, drained and asked again, in order.
test("a pi input withdrawn before the run settles is never prompted; the next held input still is", async () => {
  const { session, pi } = await open();
  const first = await session.prompt("first");
  const withdrawn = await session.queue("withdrawn");
  const kept = await session.queue("kept");
  expect(await withdraw(session, inputIdOf(withdrawn))).toBe("accepted");
  pi.end();
  expect(await awaitTurnEnd(session, first.seq)).toEqual({ kind: "completed" });
  await settle();
  expect(pi.prompts).toEqual(["first", "kept"]);
  expect(await withdraw(session, inputIdOf(kept))).toBe("not_queued");
  expect(await withdraw(session, inputIdOf(withdrawn))).toBe("not_queued");
  expect(await withdraw(session, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")).toBe("not_queued");
  pi.end();
  await session.dispose();
});

// oxlint-disable-next-line eslint/max-statements -- Check dispatch, terminal drop and post-dispose refusal together.
test("a queue while idle is prompted at once; after dispose a withdraw is refused disposed", async () => {
  const { session, pi } = await open();
  const idle = await session.queue("idle");
  expect(await withdraw(session, inputIdOf(idle))).toBe("not_queued");
  await settle();
  expect(pi.prompts).toEqual(["idle"]);
  const held = await session.queue("held");
  await session.dispose();
  const view = session.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  expect(view.messages.find(message => message.kind === "input" && message.input.input === "held")).toMatchObject({ kind: "input", input: { state: "dropped", reason: "never_sent" } });
  expect(await withdraw(session, inputIdOf(held))).toBe("disposed");
  expect(pi.prompts).toEqual(["idle"]);
});

// oar#231: pi runs in the host process, so its memory is the host's own.
test("a pi session has no resources(): it has no process of its own", async () => {
  const { session } = await open();
  expect("resources" in session).toBe(false);
  await session.dispose();
});

test("an abort taken over before agent_start reaches the SDK when its run starts", async () => {
  const { session, pi } = await open();
  pi.deferStart = true;
  const starting = session.prompt("start later");
  await settle();
  expect(await session.abort()).toMatchObject({ response: { body: { kind: "accepted" } } });
  expect(session.records().some((record) => record.kind === "frame" && record.body.type === "agent_settled")).toBe(false);
  pi.begin();
  const started = await starting;
  expect(await awaitTurnEnd(session, started.seq)).toEqual({ kind: "aborted" });
  await session.dispose();
});

// Extensions can start runs through the SDK without an OAR prompt request.
test("a native Pi run is running before its first content, with no invented prompt", async () => {
  const { session, pi } = await open();
  const nativeRun = pi.prompt("native extension input");
  const record = session.records().at(-1);
  expect(session.status().value).toEqual({ kind: "running", phase: "waiting_model", sinceSeq: record?.seq, lastEventAt: record?.receivedAt });
  expect(session.records().filter((item) => item.kind === "request").map((item) => item.body)).toEqual([{ kind: "open", placement: "auto" }]);
  pi.end();
  await nativeRun;
  expect(session.status().value).toEqual({ kind: "idle", lastTurnOutcome: { kind: "completed" } });
  await session.dispose();
});

// oxlint-disable-next-line eslint/max-statements -- Observe the bounded cleanup, then resolve the deliberately stuck native abort.
test("dispose releases a session whose native abort never settles, without inventing an end", async () => {
  const { session, pi } = await open();
  await session.prompt("running");
  const abort = Promise.withResolvers<void>();
  vi.spyOn(pi, "abort").mockReturnValue(abort.promise);
  const dispose = vi.spyOn(pi, "dispose");
  const shutdown = vi.spyOn(pi.extensionRunner, "emit");
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  vi.useFakeTimers();
  const closing = session.dispose();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(dispose).toHaveBeenCalledOnce();
    await closing;
    expect(shutdown).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("abort"), { code: "OAR_PI_SHUTDOWN_TIMEOUT" });
    expect(session.records().some((record) => record.kind === "frame" && record.body.type === "agent_settled")).toBe(false);
    await session.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    abort.resolve();
    await closing;
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
  // A late native abort completion must not run shutdown hooks on a context
  // that the timeout has already disposed.
  expect(shutdown).not.toHaveBeenCalled();
});

// oxlint-disable-next-line max-statements -- Observe and reenter precisely at the SDK terminal frame.
test("Pi SDK compaction end releases the gate before observers see idle", async () => {
  const { session, pi } = await open();
  const observed: { kind: string; prompt: ReturnType<typeof session.prompt> }[] = [];
  try {
    expect(typeof session.compact).toBe("function");
    const pending = session.compact?.();
    session.rawEvents(record => {
      if (record.kind !== "frame" || !record.body.events.some(event => event.kind === "compaction_ended")) { return; }
      observed.push({ kind: session.status().value.kind, prompt: session.prompt("next") });
    });
    pi.emit({ type: "compaction_end", reason: "manual", aborted: false }); await pending;
    expect(observed).toHaveLength(1); expect(observed[0]?.kind).toBe("idle");
    expect(await observed[0]?.prompt).toMatchObject({ kind: "accepted" });
    expect(await session.prompt("cannot-overtake-next")).toMatchObject({ kind: "rejected", code: "busy" });
  } finally { await session.dispose(); }
});

// oxlint-disable-next-line eslint/max-statements -- Verify both dispose races in one lifecycle.
test("dispose and withdraw races preserve their distinct outcomes", async () => {
  const { session } = await open();
  await session.prompt("active");
  const withdrawn = await session.queue("withdrawn");
  await Promise.all([withdraw(session, inputIdOf(withdrawn)), session.dispose()]);
  const withdrawnWait = inputWait(0, inputIdOf(withdrawn));
  expect(session.records().map(record => withdrawnWait.read(record)).filter(outcome => outcome !== null)).toEqual([{ kind: "aborted" }]);
  const conversation = session.records().reduce((state, record) => reduceConversation(state, record, "stream"), initialConversation());
  expect([...conversation.inputs.values()].find(input => input.input === "withdrawn")).toMatchObject({ state: "withdrawn" });

  const other = await open();
  await other.session.prompt("active");
  const held = await other.session.queue("held");
  await Promise.all([other.session.queue("held"), other.session.dispose()]);
  const heldWait = inputWait(0, inputIdOf(held));
  expect(other.session.records().map(record => heldWait.read(record)).filter(outcome => outcome !== null)).toEqual([{ kind: "failed", failure: "unknown", reason: "the session ended before the adapter sent this queued input" }]);
  const view = other.session.records().reduce((state, record) => reduceSessionView(state, record, "stream"), initialSessionView());
  expect(view.messages.find(message => message.kind === "input" && message.input.input === "held")).toMatchObject({ input: { state: "dropped", reason: "never_sent" } });
});
