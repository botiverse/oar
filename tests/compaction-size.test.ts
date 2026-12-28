import { expect, test } from "vitest";
import type { Frame, RuntimeEventBody } from "../packages/oar/src/index.js";
import { viewOf } from "../packages/oar/src/observe/session-view.js";
import { compactionSize } from "../packages/oar/src/shared/compaction-size.js";
import { createKapProjection, projectKapFrame } from "../packages/oar/src/runtimes/kimi/kap-projection.js";
import { foldMuseNotification, initialMuseProjection } from "../packages/oar/src/runtimes/muse/projection.js";
import { foldPiEvent, initialPiProjection } from "../packages/oar/src/runtimes/pi/projection.js";
import { claudePrompted, foldClaudeStdout, initialClaudeProjection } from "../packages/oar/src/runtimes/claude/projection.js";

function eventsOf(commands: readonly object[]): readonly unknown[] {
  return commands.flatMap((command) => "body" in command && typeof command.body === "object" && command.body !== null && "events" in command.body ? command.body.events : []);
}

const ended = { kind: "compaction_ended", outcome: "completed", trigger: "auto" } as const;

function kimi(before: number, after?: number): unknown {
  const item = { type: "system", kind: "compaction", item_id: "c", status: "ended", outcome: "completed", trigger: "auto", tokens_before: before, tokens_after: after };
  return projectKapFrame(createKapProjection("s"), { type: "item.ended", agent_id: "main", turn_id: "t", item }, { manualCompactionActive: false }).body.events.at(-1);
}

test("Kimi KAP reports the whole context before and after, and 0 means it kept no size", () => {
  // The sizes are from experiments/kimi-kap-wire/wire-samples.jsonl.
  expect(kimi(31_035, 30_812)).toEqual({ ...ended, compactionId: "c", tokensBefore: 31_035, tokensAfter: 30_812 });
  expect(kimi(0)).toEqual({ ...ended, compactionId: "c" });
});

test("Muse reports its token budget before and after", () => {
  const item = { itemId: "c", kind: "compaction", status: "completed", trigger: "auto", tokensBefore: 182_000, tokensAfter: 41_000 };
  const { commands } = foldMuseNotification(initialMuseProjection("s"), "item/completed", { sessionId: "s", item });
  expect(eventsOf(commands)).toEqual([{ ...ended, compactionId: "c", tokensBefore: 182_000, tokensAfter: 41_000 }]);
});

test("Claude and Pi count only the kept messages afterwards, so only the first size is reported", () => {
  const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 22_593, post_tokens: 1386 } };
  const claude = foldClaudeStdout(claudePrompted(initialClaudeProjection), boundary);
  expect(eventsOf(claude.commands)).toEqual([{ ...ended, tokensBefore: 22_593 }]);
  const result = { summary: "s", firstKeptEntryId: "e", tokensBefore: 22_593, estimatedTokensAfter: 1386 };
  const pi = foldPiEvent(initialPiProjection, { type: "compaction_end", reason: "threshold", result, aborted: false, willRetry: false });
  expect(eventsOf(pi.commands)).toEqual([{ ...ended, trigger: "threshold", tokensBefore: 22_593 }]);
});

test("a compaction notice keeps the sizes", () => {
  const { kind: cause, ...rest } = { ...ended, tokensBefore: 182_000, tokensAfter: 41_000 };
  const events: RuntimeEventBody[] = [{ kind: "compaction_ended", ...rest }];
  const record: Frame = { kind: "frame", seq: 0, sessionId: "s", agentPath: [], receivedAt: 1, body: { type: "native", native: {}, events } };
  expect(viewOf([record], "stream", "s").messages).toMatchObject([{ sections: [{ parts: [{ kind: "notice", notice: { cause, ...rest } }] }] }]);
});

test("compactionSize omits positive fractional values that round to zero", () => {
  expect(compactionSize(0.1, 0.4)).toEqual({});
  expect(compactionSize(0.5, 1.6)).toEqual({ tokensBefore: 1, tokensAfter: 2 });
});
