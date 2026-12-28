import type { RawEvent } from "../contracts/session.js";
import { createConversationReplay, type ConversationState } from "./conversation.js";
import type { SessionView, ViewMessage, ViewPart, ViewSection } from "./session-view.js";

export interface MutableSection extends ViewSection {
  parts: ViewPart[];
}

interface ToolGroup {
  readonly section: number;
  readonly positions: number[];
}

/** One unpublished range. Never adopt a writable array from its starting checkpoint. */
export class ViewReplay {
  messages: ViewMessage[] | undefined;
  #positions: Map<string, number> | undefined;
  #queued: Set<string> | undefined;
  readonly #advance: ReturnType<typeof createConversationReplay>;
  readonly #owned = new WeakSet<ViewSection>();
  #writable: ViewSection[] | undefined;
  #indexed: readonly ViewSection[] | undefined;
  readonly #tools = new Map<string, ToolGroup[]>();
  #section = 0;
  #part = 0;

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

  /** Only the most recently written segment needs a reusable array. A
   * shallow copy preserves every tool position in the source array. */
  sectionsForWrite(sections: readonly ViewSection[]): ViewSection[] {
    if (this.#writable === sections) { return this.#writable; }
    this.#writable = [...sections];
    if (this.#indexed === sections) { this.#indexed = this.#writable; }
    return this.#writable;
  }

  owns(section: ViewSection): section is MutableSection {
    return this.#owned.has(section);
  }

  own(section: MutableSection): void {
    this.#owned.add(section);
  }

  /** Revisit the last indexed section before advancing. It may have grown
   * before a lane switch. Rewrites preserve call IDs and part positions.
   * The caller searches newest sections first, then parts in append order. */
  toolGroups(sections: readonly ViewSection[], callId: string): readonly ToolGroup[] {
    if (this.#indexed !== sections) {
      this.#indexed = sections;
      this.#tools.clear();
      this.#section = 0;
      this.#part = 0;
    }
    while (this.#section < sections.length) {
      const parts = sections[this.#section]?.parts ?? [];
      for (; this.#part < parts.length; this.#part += 1) {
        const part = parts[this.#part];
        if (part?.kind !== "tool") { continue; }
        const groups = this.#tools.get(part.callId);
        const last = groups?.at(-1);
        if (last?.section === this.#section) { last.positions.push(this.#part); }
        else {
          const group = { section: this.#section, positions: [this.#part] };
          if (groups === undefined) { this.#tools.set(part.callId, [group]); }
          else { groups.push(group); }
        }
      }
      if (this.#section + 1 === sections.length) { break; }
      this.#section += 1;
      this.#part = 0;
    }
    return this.#tools.get(callId) ?? [];
  }
}
