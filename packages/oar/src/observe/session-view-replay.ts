import type { RawEvent } from "../contracts/session.js";
import { createConversationReplay, type ConversationState } from "./conversation.js";
import type { SessionView, ViewMessage, ViewPart, ViewSection } from "./session-view.js";

export interface MutableSection extends ViewSection {
  parts: ViewPart[];
}

/** One unpublished range. Never adopt a writable array from its starting checkpoint. */
export class ViewReplay {
  messages: ViewMessage[] | undefined;
  #positions: Map<string, number> | undefined;
  #queued: Set<string> | undefined;
  readonly #advance: ReturnType<typeof createConversationReplay>;
  #tail: MutableSection | undefined;
  readonly #tools = new Map<string, number[]>();
  #indexed = 0;

  constructor(previous: SessionView) {
    this.#advance = createConversationReplay(previous.conversation);
  }

  conversation(record: RawEvent, streamId: string): ConversationState {
    const state = this.#advance(record, streamId);
    if (this.#queued === undefined) { return state; }
    // Every event in a frame sees the final input states for that record,
    // even when turn_active precedes the queue evidence in the update list.
    for (const update of state.updates) {
      if (update.kind !== "input") { continue; }
      if (update.input.turn?.state === "queued") { this.#queued.add(update.input.id); }
      else { this.#queued.delete(update.input.id); }
    }
    return state;
  }

  // Avoid scanning the checkpoint for batches containing only streamed content.
  hasQueued(state: ConversationState): boolean {
    if (this.#queued === undefined) {
      this.#queued = new Set();
      for (const input of state.inputs.values()) {
        if (input.turn?.state === "queued") { this.#queued.add(input.id); }
      }
    }
    return this.#queued.size > 0;
  }

  inputPositions(messages: readonly ViewMessage[]): Map<string, number> {
    if (this.#positions === undefined) {
      this.#positions = new Map();
      this.#indexInputs(messages, 0);
    }
    return this.#positions;
  }

  /** Removing a provisional turn can shift input positions too. */
  removed(index: number, message: ViewMessage | undefined): void {
    if (this.#positions === undefined || this.messages === undefined) { return; }
    if (message?.kind === "input") { this.#positions.delete(message.id); }
    this.#indexInputs(this.messages, index);
  }

  #indexInputs(messages: readonly ViewMessage[], start: number): void {
    for (let i = start; i < messages.length; i += 1) {
      const message = messages[i];
      if (message?.kind === "input") { this.#positions?.set(message.id, i); }
    }
  }

  /** Only the last section we wrote is cached. A lane switch or a rewrite
   * that replaces the section makes the identity check miss automatically. */
  get tail(): MutableSection | undefined { return this.#tail; }

  own(section: MutableSection): void {
    this.#tail = section;
    this.#tools.clear();
    this.#indexed = 0;
  }

  /** Parts in an owned section append or update in place. Updates preserve
   * callId. Keep duplicate positions in order for the first eligible match. */
  toolPositions(callId: string): readonly number[] {
    const parts = this.#tail?.parts;
    if (parts === undefined) { return []; }
    for (; this.#indexed < parts.length; this.#indexed += 1) {
      const part = parts[this.#indexed];
      if (part?.kind !== "tool") { continue; }
      const positions = this.#tools.get(part.callId);
      if (positions === undefined) { this.#tools.set(part.callId, [this.#indexed]); }
      else { positions.push(this.#indexed); }
    }
    return this.#tools.get(callId) ?? [];
  }
}
