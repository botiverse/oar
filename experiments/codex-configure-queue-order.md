# Codex configure and queue order

This experiment supplies the Codex side of the `Session.configure` gate in
[#1242](https://github.com/botiverse/oar/issues/1242). It uses the native Codex
app-server and a local aimock provider. No provider account or model tokens are
needed.

## Reproduction

On Windows, with Codex available as `codex.cmd`:

```powershell
$env:OAR_CODEX_BIN = "C:\Users\me\AppData\Roaming\npm\codex.cmd"
corepack pnpm tsx experiments/codex-configure-queue-order.ts
```

The probe first sets the thread to `low`, holds an active provider request,
adds a native queued follow-up, issues `thread/settings/update { effort:
"high" }` while the first turn is active, then releases the first request. It
records the native notifications and the raw provider request for the queued
turn in `evidence.json`.

## Observation

Observed on 2026-12-17 with Codex CLI `0.177.4` on Windows x64:

- `thread/queue/add` accepted `queued-follow-up` while the thread was at
  `effort: "low"`.
- Both settings updates returned `{}` and emitted read-back notifications.
- The queued turn's Responses request carried `reasoning.effort: "high"`, even
  though it was admitted before the high-effort update was requested.
- The queued turn completed with the local scripted provider response.

This demonstrates a causal-ordering hazard for `Session.configure`. Codex does
not snapshot settings when `thread/queue/add` accepts an input, so a native
settings update changes an already queued submission retroactively. A portable
OAR control must therefore refuse configuration while a turn or queued input
is pending, or define an explicit idle / between-turn boundary that prevents
this mutation. It does not establish an OAR API. Equivalent boundaries still
need to be tested for the other runtimes.

The detailed run artifact is intentionally left under the ignored
`oar-trial-run/` directory because it contains temporary paths and full native
wire data.
