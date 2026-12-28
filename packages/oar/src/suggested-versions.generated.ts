// Generated from packages/oar/assets/suggested-versions.json by packages/oar/scripts/generate-suggested-versions.mjs.
// Do not edit by hand; update the JSON asset and run `pnpm --filter @botiverse/oar build`.
const bundledSuggestedVersionsRaw: unknown = {
  "schemaVersion": 1,
  "updatedAt": "2026-12-22",
  "runtimes": {
    "codex": {
      "version": "0.177.3",
      "reason": "Supports GPT-6.3 Astra (gpt-6.3-astra)",
      "verifiedAt": "2026-12-12",
      "evidence": "https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/models-manager/models.json"
    },
    "claude": {
      "version": "2.1.354",
      "reason": "Built-in catalog recognition for Claude Opus 5.6 (claude-opus-5-6) and Claude Sonnet 5.6 (claude-sonnet-5-6)",
      "verifiedAt": "2026-12-22",
      "evidence": "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21354"
    }
  }
};

export default bundledSuggestedVersionsRaw;
