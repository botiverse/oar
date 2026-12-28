/** A native count of the whole context. Kimi writes 0 for a size it did not keep, and no compaction starts from or leaves nothing. */
function contextTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) { return undefined; }
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

/** The size fields of a `compaction_ended` event. Pass only counts of the whole context, not of the kept messages. */
export function compactionSize(before: unknown, after?: unknown): { readonly tokensBefore?: number; readonly tokensAfter?: number } {
  const tokensBefore = contextTokens(before);
  const tokensAfter = contextTokens(after);
  return { ...(tokensBefore === undefined ? {} : { tokensBefore }), ...(tokensAfter === undefined ? {} : { tokensAfter }) };
}
