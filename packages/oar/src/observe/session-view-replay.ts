import type { RawEvent } from "../contracts/session.js";
import { createConversationReplay, type ConversationState } from "./conversation.js";
import type { ViewMessage, ViewPart, ViewSection } from "./session-view.js";

export interface MutableSection extends ViewSection {
  parts: ViewPart[];
}

/** Owned by one viewOf call. No index or mutable handle is published with the view. */
export class ViewReplay {
  readonly messages: ViewMessage[] = [];
  readonly inputPositions = new Map<string, number>();
  readonly queued = new Set<string>();
  readonly #advance = createConversationReplay();
  #tail: MutableSection | undefined;
  readonly #tools = new Map<string, number[]>();
  #indexed = 0;

  conversation(record: RawEvent, streamId: string): ConversationState {
    const state = this.#advance(record, streamId);
    // Every event in a frame sees the final input states for that record,
    // even when turn_active precedes the queue evidence in the update list.
    for (const update of state.updates) {
      if (update.kind !== "input") { continue; }
      if (update.input.turn?.state === "queued") { this.queued.add(update.input.id); }
      else { this.queued.delete(update.input.id); }
    }
    return state;
  }

  /** Removing a provisional turn can shift input positions too. */
  removed(index: number, message: ViewMessage | undefined): void {
    if (message?.kind === "input") { this.inputPositions.delete(message.id); }
    for (let i = index; i < this.messages.length; i += 1) {
      const shifted = this.messages[i];
      if (shifted?.kind === "input") { this.inputPositions.set(shifted.id, i); }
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
