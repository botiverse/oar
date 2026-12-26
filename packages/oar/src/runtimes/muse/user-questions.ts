import type { UserQuestionAnswer, UserQuestionPrompt } from "../../contracts/user-questions.js";
import { automaticAppReply } from "../../shared/automatic-app-reply.js";
import type { JsonRecord } from "../../shared/json.js";
import type { SessionKernel } from "../../shared/session-kernel.js";
import { userQuestionOf } from "../../shared/user-question-prompt.js";
import type { UserQuestions } from "../../shared/user-questions.js";
import type { MspClient } from "./msp-client.js";
import { fireMspRequest } from "./rpc-control.js";
import { uuidv7 } from "./uuidv7.js";

/** Parse MSP `userInput/requested` params into an OAR `UserQuestionPrompt`. */
export function parseMuseUserQuestionPrompt(params: JsonRecord): UserQuestionPrompt | null {
  return userQuestionOf("userInput/requested", params);
}

function buildMuseAnswers(prompt: UserQuestionPrompt, answer: Extract<UserQuestionAnswer, { kind: "answered" }>): JsonRecord[] {
  const result: JsonRecord[] = [];
  for (const item of prompt.questions) {
    const given = answer.answers[item.id];
    const selected = given?.selected ?? [];
    const note = given?.text !== undefined && given.text.length > 0 ? given.text : undefined;
    if (item.multiSelect && selected.length > 0) {
      result.push({ questionId: item.id, selectedLabels: [...selected], ...(note === undefined ? {} : { note }) });
    } else if (!item.multiSelect && selected.length > 0) {
      result.push({ questionId: item.id, selectedLabel: selected[0], ...(note === undefined ? {} : { note }) });
    } else {
      result.push({ questionId: item.id, freeText: given?.text ?? "" });
    }
  }
  return result;
}

export interface MuseUserInputHandler {
  onRequested(params: JsonRecord, nativeType?: "userInput/request" | "userInput/requested", onPublished?: () => void): void;
  onSettled(params: JsonRecord): boolean;
}

/** Coordinate MSP `userInput/request`, `userInput/requested`, and `userInput/settled` with OAR `UserQuestions`. */
export function createMuseUserInputHandler(
  kernel: SessionKernel,
  client: MspClient,
  sessionId: string,
  questions: UserQuestions | undefined,
): MuseUserInputHandler {
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  return {
    onRequested(params, nativeType, onPublished) {
      const type = nativeType ?? "userInput/requested";
      const userInputId = typeof params.userInputId === "string" ? params.userInputId : undefined;
      if (userInputId === undefined || seen.has(userInputId)) {
        if (kernel.unreachable() === null) { onPublished?.(); }
        return;
      }
      seen.add(userInputId);
      const prompt = questions === undefined ? null : parseMuseUserQuestionPrompt(params);
      const requestId = globalThis.crypto.randomUUID();
      if (questions !== undefined && prompt !== null) {
        // Hold before publishing so synchronous observers can answer immediately
        // and cannot alter the parsed prompt before it is registered.
        pending.set(userInputId, requestId);
        questions.hold(requestId, prompt, (answer) => {
          if (answer.kind === "declined") {
            const payload = { commandId: uuidv7(), sessionId, userInputId };
            return {
              send: (): void => { fireMspRequest(client, "userInput/cancel", payload); },
              recorded: { cancelled: true },
            };
          }
          const answers = buildMuseAnswers(prompt, answer);
          const payload = { commandId: uuidv7(), sessionId, userInputId, answers };
          return {
            send: (): void => { fireMspRequest(client, "userInput/answer", payload); },
            recorded: { answers },
          };
        });
        kernel.request("toApp", { kind: "native", type, native: structuredClone(params) }, { id: requestId });
        if (kernel.unreachable() === null) { onPublished?.(); }
        return;
      }
      kernel.request("toApp", { kind: "native", type, native: params }, { id: requestId });
      if (kernel.unreachable() !== null) { return; }
      onPublished?.();
      automaticAppReply(kernel, requestId, () => {
        fireMspRequest(client, "userInput/cancel", { commandId: uuidv7(), sessionId, userInputId });
        return { cancelled: true };
      });
    },
    onSettled(params) {
      const userInputId = typeof params.userInputId === "string" ? params.userInputId : undefined;
      const requestId = userInputId === undefined ? undefined : pending.get(userInputId);
      if (userInputId !== undefined) { pending.delete(userInputId); }
      if (requestId !== undefined && questions?.withdraw(requestId) === true) {
        kernel.frame({ type: "userInput/settled", native: params, events: [{ kind: "app_request_cancelled", requestId }] });
        return true;
      }
      return false;
    },
  };
}
