# Codex thread effort and the first Responses request

On Linux x64 with Codex 0.177.4, the thread setting and the first request's
`reasoning.effort` differed for **10 of the 69 model and level pairs in the
picker**. The difference also occurred outside the picker. In all 75 cases
the native `thread/start` reply, OAR's `session.effort().value` at open and
after the turn, and the request's client metadata agreed with the setting.
Each turn completed with one request to a local scripted provider.

## Results

The table groups identical observations from 2026-12-14. The native column
is `reasoningEffort`. The metadata column is `reasoning_effort` inside the
JSON string `client_metadata["x-codex-turn-metadata"]` in the same request as
the last column. The model in the reply and the request matched the selected
ID in every case.

| Picker | Model | Configured effort | Native | OAR | Metadata | `reasoning.effort` |
| --- | --- | --- | --- | --- | --- | --- |
| Listed | `gpt-5.5` | `high` | `high` | `high` | `high` | `high` |
| Listed | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra` | `ultra` | `ultra` | `ultra` | `ultra` | `xhigh` |
| Listed | `gpt-6-sol`, `gpt-5.6-sol`, `gpt-5.6-terra` | `ultra` | `ultra` | `ultra` | `ultra` | `max` |
| Listed | `gpt-6.3-astra` | `persistent` | `persistent` | `persistent` | `persistent` | `disabled` |
| Level absent | `gpt-5.5` | `ultra` | `ultra` | `ultra` | `ultra` | `xhigh` |
| Level absent | `gpt-5.5` | `oar-no-such-effort` | `oar-no-such-effort` | `oar-no-such-effort` | `oar-no-such-effort` | `oar-no-such-effort` |
| Model absent | `gpt-5.1`, `oar-test-unknown-343` | `high` | `high` | `high` | `high` | `high` |
| Model absent | `gpt-5.1`, `oar-test-unknown-343` | `ultra` | `ultra` | `ultra` | `ultra` | `medium` |

The `gpt-5.5` / `high` control illustrates the 59 matching listed pairs.
All 12 models listed `low`, `medium`, `high` and `xhigh`. All except
`gpt-5.5` also listed `max`. Each of those values reached the provider
unchanged. The remaining two models without `ultra` were `gpt-6-luna`
and `gpt-5.6-luna`.

These are first-request observations for this custom Responses provider.
In particular, `disabled` describes one field on that request. The fixture
cannot establish how a real provider would interpret or bill it, what
reasoning took place, or how a longer session would behave. The results
give no general fallback rule for other models, providers or versions.

## Reproduce

Use the repository dependencies and the official Codex 0.177.4 executable
in an isolated environment with only loopback networking. The measured
run used Node 24.22.3 and OAR source at `53d8ae0e` (0.154.0).

```sh
OAR_CODEX_BIN="$(command -v codex)" pnpm tsx experiments/codex-effort/probe.ts
```

The [probe](probe.ts) reads the visible native `model/list` pages with the
[custom provider settings](../../docs/runtimes/codex.md#user-configuration)
and compares the IDs and levels with OAR's default fresh-home `listModels`.
The native provider is `host` and `config/read` starts with
`model_reasoning_effort: null`. For each pair the probe creates a fresh
home and working directory, supplies a synthetic key and opens a new
thread with `SessionOptions.effort`. OAR sets
[`thread/start.config.model_reasoning_effort`](../../packages/oar/src/runtimes/codex/open.ts).
The probe reads the native reply from the open frame and captures the
request body [before aimock normalizes it](../../sea-trial/harness/raw-capture.ts).
It prints the catalog followed by one JSON line per case, retaining only
the model and effort values. Two runs produced identical rows.
