# Reference data

Run these development commands from `packages/oar-rs` in a full checkout. Building or running the Rust SDK does not require these scripts.

Use Node.js 24, Rust with rustfmt and esbuild (tested with 0.28.2). Install the reference package in an isolated directory to make its dependencies available. The build script transpiles the TypeScript source from this Git checkout into `.work/reference/git/dist`.

```sh
npm install --ignore-scripts --omit=optional --prefix .work/reference @botiverse/oar@0.155.4
node scripts/reference-build.mjs
node scripts/catalog.mjs
node scripts/reference-api.mjs
node scripts/reference.mjs
node scripts/reference-codex.mjs
node scripts/reference-acp.mjs
node scripts/reference-stream.mjs
npm install --ignore-scripts --prefix .work/pi-sdk @earendil-works/pi-ai@1.9.0 @earendil-works/pi-coding-agent@1.9.0
node scripts/reference-pi.mjs
node scripts/reference-usage.mjs
cargo test --locked --test public_api --test catalog --test views --test codex_replay --test acp_replay --test stream_replay --test pi_replay --test usage
```

Use the TypeScript reference at `5b2abec5` to reproduce the API map, capability catalog, stream-json replay and comparisons for host approvals and live Codex settings. This leaves the working tree's TypeScript source untouched.

```sh
mkdir -p .work/reference/source
git -C ../.. archive 5b2abec5:packages/oar src assets package.json | tar -xf - -C .work/reference/source
export OAR_REFERENCE_SOURCE=.work/reference/source
node scripts/reference-build.mjs
node scripts/catalog.mjs
node scripts/reference-api.mjs
node scripts/reference-stream.mjs
```

Run the direct observer comparison with `cargo test --locked --test reference_views -- --ignored --nocapture`. It only needs the reference build, the existing fixtures and Node.js 24. Set `OAR_TEST_NODE_BIN` to the directory containing `node` if needed. The test starts `scripts/compare-views.mjs`, reads a JSON line per scenario and reports any mismatched field paths. It includes recorded vendor traffic, merged and withdrawn input, reordered receipts, concurrent child sessions and termination. With a reference that supports `configure`, it also compares Codex settings changes and rejected controls. When the reference exports `approvalOf`, the test also compares request categories, display text, approval actions and choices for ACP, Claude and Qwen stream-json, Codex app-server and Muse MSP. The generated stream stays in memory.

Review any changed files in `assets`, `API.md`, `tests/public_api.rs` and `tests/fixtures` when updating the reference. The raw traces stay in the repository's `tests/replay/fixtures` directory. A regenerated oracle is useful only after the corresponding behavior has been reviewed.

The upstream DSH plugin in `tests/fixtures` is used only by the fake DSH executable in the integration tests. The Cargo package excludes test peers, the reference build and these development scripts. The link at `assets/upstream` points to `packages/oar/assets`. Cargo follows it when packaging, so produce the archive from a checkout with symlinks enabled. On Windows, building from a checkout with symlinks disabled also works. The build script reads the original assets, generates offline data URIs and stages suggested versions in Cargo's output directory. Only brand display names are generated from the TypeScript registry.
