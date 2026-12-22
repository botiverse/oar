/* oxlint-disable import/prefer-default-export -- One shared fixture model. */
/**
 * A model claude reports fast mode `on` for. Not the `opus` alias: from
 * 2.1.354 it resolves to claude-opus-5-6, for which claude reports `off`.
 */
export const CLAUDE_FAST_MODEL = "claude-opus-5-5";
