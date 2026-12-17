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

The probe holds an active provider request, adds a native queued follow-up,
issues `thread/settings/update { effort: "high" }`, then releases the first
request. It records the native notifications and the raw provider request for
the queued turn in `evidence.json`.

## Observation

Observed on 2026-12-17 with Codex CLI `0.177.4` on Windows x64:

- `thread/queue/add` accepted `queued-follow-up`.
- `thread/settings/update` returned `{}`.
- `thread/settings/updated` reported `effort: "high"` before the queued
  `turn/started` notification.
- The queued turn's Responses request carried `reasoning.effort: "high"`.
- The queued turn completed with the local scripted provider response.

This establishes the native ordering needed by `Session.configure` for Codex.
It does not establish an OAR API. OAR still needs to keep an accepted queued
input behind an in-flight configure, record the acknowledgement and read-back,
and test equivalent ordering for the other runtimes.

The detailed run artifact is intentionally left under the ignored
`oar-trial-run/` directory because it contains temporary paths and full native
wire data.
