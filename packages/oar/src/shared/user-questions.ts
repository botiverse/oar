import type { AnswerQuestionOutcome, AnswerQuestionRejectionCode, UserQuestionAnswer, UserQuestionControl, UserQuestionItem, UserQuestionPrompt } from "../contracts/user-questions.js";
import type { RecordAt, SessionKernel } from "./session-kernel.js";

/** A reply as the runtime gets it, and as the stream keeps it (secret answers redacted). */
export interface NativeReply { readonly send: () => void; readonly recorded: unknown }

interface Pending { readonly prompt: UserQuestionPrompt; readonly reply: (answer: UserQuestionAnswer) => NativeReply; readonly at?: RecordAt }

/** Questions a host opted into answering (`SessionOptions.userQuestions`): held without a deadline until answered, withdrawn, or the runtime is gone. */
export interface UserQuestions {
  /** Hold before publishing the request so synchronous observers can answer. */
  readonly hold: (requestId: string, prompt: UserQuestionPrompt, reply: (answer: UserQuestionAnswer) => NativeReply, at?: RecordAt) => void;
  /** The runtime no longer waits; true when the question was still unanswered. */
  readonly withdraw: (requestId: string) => boolean;
  /** Retire unanswered questions when the enclosing turn closes. */
  readonly clear: () => readonly string[];
  readonly answer: (requestId: string, answer: UserQuestionAnswer) => Promise<AnswerQuestionOutcome>;
}

/** Read and deep-copy a submitted answer once, before any adapter yields. */
function snapshotAnswerEntry(value: unknown): { readonly selected?: readonly string[]; readonly text?: string } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) { return null; }
  let selected: readonly string[] | undefined = undefined;
  if ("selected" in value && value.selected !== undefined) {
    if (!Array.isArray(value.selected) || !value.selected.every((label): label is string => typeof label === "string")) {
      return null;
    }
    selected = [...value.selected];
  }
  let text: string | undefined = undefined;
  if ("text" in value && value.text !== undefined) {
    if (typeof value.text !== "string") { return null; }
    text = value.text;
  }
  return {
    ...(selected === undefined ? {} : { selected }),
    ...(text === undefined ? {} : { text }),
  };
}

function userQuestionAnswer(value: unknown): UserQuestionAnswer | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("kind" in value)) { return null; }
  const { kind } = value;
  if (kind === "declined") {
    const reason = "reason" in value ? value.reason : undefined;
    if (reason === undefined) { return { kind }; }
    return typeof reason === "string" ? { kind, reason } : null;
  }
  if (kind === "answered" && "answers" in value) {
    const rawAnswers = value.answers;
    if (rawAnswers === null || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) { return null; }
    const entries: [string, { readonly selected?: readonly string[]; readonly text?: string }][] = [];
    for (const [id, entry] of Object.entries(rawAnswers)) {
      const copied = snapshotAnswerEntry(entry);
      if (copied === null) { return null; }
      entries.push([id, copied]);
    }
    return { kind, answers: Object.fromEntries(entries) };
  }
  return null;
}

/** Expose the control only for adapters that hold host user questions. */
export function userQuestionControl(adapter: UserQuestionControl): UserQuestionControl {
  const answer = adapter.answerQuestion?.bind(adapter);
  if (answer === undefined) { return {}; }
  return {
    async answerQuestion(requestId, response) {
      const submitted = userQuestionAnswer(response);
      if (submitted === null) {
        return { kind: "rejected", requestId, code: "unsupported", reason: "Invalid user question answer" };
      }
      const outcome = await answer(requestId, submitted);
      return outcome;
    },
  };
}

function itemProblem(item: UserQuestionItem, given: { readonly selected?: readonly string[]; readonly text?: string }): string | null {
  const selected = given.selected ?? [];
  if (selected.length > 1 && !item.multiSelect) { return "takes one selected option"; }
  const labels = new Set((item.options ?? []).map((option) => option.label));
  const unknown = selected.find((label) => !labels.has(label));
  if (unknown !== undefined) { return `has no option ${JSON.stringify(unknown)}; give other words as text`; }
  if (given.text !== undefined && given.text !== "" && !item.allowOther && (item.options?.length ?? 0) > 0) { return "takes only its own options"; }
  return null;
}

function answerProblem(prompt: UserQuestionPrompt, answer: UserQuestionAnswer): string | null {
  if (answer.kind === "declined") { return null; }
  for (const [id, given] of Object.entries(answer.answers)) {
    const item = prompt.questions.find((question) => question.id === id);
    if (item === undefined) { return `the request asks no question ${JSON.stringify(id)}`; }
    const problem = itemProblem(item, given);
    if (problem !== null) { return `question ${JSON.stringify(id)} ${problem}`; }
  }
  return null;
}

export function createUserQuestions(kernel: SessionKernel): UserQuestions {
  const pending = new Map<string, Pending>();
  const open = new Set<string>();
  const resolved = new Set<string>();
  const disposeIds = new Set<string>();
  let terminated = kernel.unreachable()?.code === "runtime_exited" || kernel.unreachable()?.code === "session_released";
  let stop: (() => void) | undefined = undefined;
  if (!terminated) {
    stop = kernel.rawEvents((record) => {
      if (record.sessionId !== kernel.sessionId || record.agentPath.length > 0) { return; }
      if (record.kind === "request" && record.direction === "toRuntime" && record.body.kind === "dispose") {
        disposeIds.add(record.id);
        pending.clear();
      } else if (record.kind === "response") {
        if (record.body.kind === "exited" || record.body.kind === "released" || (record.body.kind === "accepted" && disposeIds.has(record.requestId))) {
          terminated = true;
          pending.clear();
          open.clear();
          disposeIds.clear();
          stop?.();
        } else {
          disposeIds.delete(record.requestId);
        }
      }
    });
  }
  const decide = (requestId: string, answer: UserQuestionAnswer, held: Pending | undefined, unknown: boolean): AnswerQuestionOutcome => {
    const refuse = (code: AnswerQuestionRejectionCode, reason: string): AnswerQuestionOutcome => ({ kind: "rejected", requestId, code, reason });
    const unreachable = kernel.unreachable();
    if (unreachable !== null) {
      pending.clear();
      return refuse(unreachable.code === "runtime_exited" ? "runtime_exited" : "disposed", unreachable.reason);
    }
    if (unknown) {
      return refuse("unknown_request", "no question with this request id waits for an answer");
    }
    if (held === undefined || !open.has(requestId) || pending.get(requestId) !== held) {
      return refuse("already_resolved", "the question was already answered or withdrawn");
    }
    const problem = answerProblem(held.prompt, answer);
    if (problem !== null) { return refuse("unsupported", problem); }
    try {
      const reply = held.reply(answer);
      reply.send();
      pending.delete(requestId);
      open.delete(requestId);
      resolved.add(requestId);
      const response = kernel.respond(requestId, { kind: "answered", native: reply.recorded }, held.at);
      return { kind: "answered", requestId, seq: response.seq, response };
    } catch (error) {
      return refuse("error", error instanceof Error ? error.message : String(error));
    }
  };
  return {
    hold: (requestId, prompt, reply, at) => {
      if (terminated) {
        pending.delete(requestId);
        return;
      }
      resolved.delete(requestId);
      open.add(requestId);
      if (kernel.unreachable() === null) {
        pending.set(requestId, { prompt, reply, ...(at === undefined ? {} : { at }) });
      } else {
        pending.delete(requestId);
      }
    },
    withdraw: (requestId) => {
      pending.delete(requestId);
      const wasOpen = open.delete(requestId);
      if (wasOpen) { resolved.add(requestId); }
      return wasOpen;
    },
    clear: () => {
      const ids = [...open];
      pending.clear();
      open.clear();
      for (const id of ids) { resolved.add(id); }
      return ids;
    },
    answer: async (requestId, answer) => {
      const submitted = userQuestionAnswer(answer);
      if (submitted === null) {
        return { kind: "rejected", requestId, code: "unsupported", reason: "Invalid user question answer" };
      }
      const held = pending.get(requestId);
      const unknown = held === undefined && !open.has(requestId) && !resolved.has(requestId);
      await Promise.resolve();
      return decide(requestId, submitted, held, unknown);
    },
  };
}
