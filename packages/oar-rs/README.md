# Open Agent Runtime for Rust

[中文快速开始](README.zh-CN.md) · [API map](API.md) · [Examples](examples) · [Upstream contracts](../../docs/spec/README.md)

The `oar` crate provides the Rust SDK and the `oar` command-line executable. It targets the `@botiverse/oar` 0.155.4 contracts and recordings at `f682de81`, with selected installation, login, control, native history and approval updates through `469d3877`. The crate version follows the upstream OAR release. It builds with Rust 1.88 or newer using Cargo and Tokio. The `dsh-sqlite` feature opts into bundled SQLite. The TLS stack can still require a C compiler in the default build.

## Try it offline

From the repository root, run

```sh
cd packages/oar-rs
cargo run --locked --example offline
cargo run --locked --bin oar -- --help
```

The [offline example](examples/offline.rs) starts a scripted agent, captures a reply, writes a voyage in memory and checks its replay. It needs no agent installation, provider account or Node.js. Cargo may download dependencies on the first build.

## Use in another Rust project

Use a local path to this checkout. The following assumes the application is next to the repository.

```toml
[dependencies]
oar = { path = "../oar/packages/oar-rs" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

Open an installed agent in a **trusted directory**. Agent tools may execute commands and modify files. The upstream Codex defaults include `approvalPolicy = "never"` and `danger-full-access`. The example explicitly selects a read-only sandbox. Use `native_permissions = Some("inherit".into())` to keep the vendor's native approval and sandbox settings. OAR declines unsupported interactive permission requests. Choose settings appropriate to your host.

```rust,no_run
use oar::{default_runtimes, PromptRunOptions, Result, SessionOptions};
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<()> {
    let codex = default_runtimes().require("codex")?;
    let options = SessionOptions::new(std::env::current_dir()?)
        .env("OAR_CODEX_SANDBOX", "read-only");
    let session = codex.open(options).await?;
    let turn = session.run(
        "Summarize the tests in this repository.",
        PromptRunOptions {
            timeout: Some(Duration::from_secs(120)),
            signal: None,
        },
    ).await;
    session.dispose().await?;
    let turn = turn?;
    turn.control().ensure_accepted()?;
    println!("{}", turn.text());
    println!("{:?}", turn.outcome());
    Ok(())
}
```

A successful control means the runtime accepted the input. Inspect `PromptRun` and its turn outcome for completion, interruption, handling by an extension, or failure. `session.dispose().await` closes a session and drains its transport. When integrating in an existing Tokio application, call the async methods from your current runtime.

## Working with sessions

- `Runtime::installation` probes local installation and version. `Runtime::session` uses a selected installation. `Runtime::open` probes and opens in one call. Set `OAR_<RUNTIME>_BIN` to an absolute executable path or a bare name, using underscores for dashes. An override is authoritative. Discovery ignores relative PATH entries and never substitutes the working directory for a missing home directory.
- Use `installed_session_capabilities` with the actual installation before showing version-dependent options. `Session::features` reports available controls. Explicit shared placement is refused for built-in runtimes that have no admitted shared implementation.
- Use `prompt`, `steer`, `queue`, `withdraw`, `deliver`, `abort`, `compact` and `stop_task` for interactive work. Goal, user question, voice, context, model-request and native-session-file support depend on the runtime. A timed-out compaction can still be in progress. Consult later records before submitting more work.
- `await_turn_end(after_seq, input_id)` waits for the next root turn end unless the stream establishes a more specific admission or queue boundary. A durable Codex queue does not emit an input-specific `input_queued` and `turn_active` pair. If you enqueue during a running turn, the first end after `queue()` can belong to that running turn. Observe its root `TurnEnded` record and use the record's sequence number to wait for the following turn. See the [control tests](tests/common/native.rs).
- `session.cursor()` captures a checkpoint. `session.events(Some(&cursor))` replays later projected events and then follows new ones. Use `session.start()` for all retained history, `None` for live events only, and `raw_events` or `records` for request, response and native frame evidence. A cursor belongs to one session.
- `observe` exposes pure and live projections for usage, conversation, tasks, progress, stall detection and session views. `open_voyage` and `read_voyage` use `oar-voyage/3`. Logs can contain source code, user text, images and native output even when known credentials are redacted. Store them as private data.
- `agents::create_subagents` manages child sessions, concurrency, depth, followups, reports and shutdown. `serve_mcp_tools` exposes scoped host tools over loopback HTTP. `agents::serve_subagent_mcp` serves the delegation tools over stdio.
- `RuntimeBackend`, `SessionAdapter` and `define_runtime` support application-defined runtimes. `scripted_runtime` supplies a deterministic test harness.

### Tool approvals

Set `SessionOptions::approvals` on every open, resume or fork. `Some(ApprovalPolicy::Host)` asks your application to handle permission requests. `Some(ApprovalPolicy::Decline)` refuses gated operations automatically. Omitting the policy preserves the adapter's existing behavior. Other built-ins reject an explicit policy before starting the agent.

| Runtime | Default | Explicit host or decline policy |
| --- | --- | --- |
| [CodeBuddy](tests/acp_approvals.rs) | `bypassPermissions` | ACP `default` or `dontAsk`. Conflicting launch flags such as `-y` or `--allowedTools` are refused. |
| [Grok](tests/acp_approvals.rs) | `--always-approve` and `yoloMode` | ACP `default` or `dontAsk`. OAR omits `yoloMode` and rejects `--always-approve` and `--yolo`. |
| [Codex](tests/codex_approvals.rs) | `approvalPolicy = "never"` and `danger-full-access` | App-server v2 uses `on-request` with the user reviewer. The sandbox defaults to `workspace-write` and `OAR_CODEX_SANDBOX=read-only` tightens it. Explicit sandbox overrides in `launch_args` still take precedence. |
| [Muse](tests/muse_approvals.rs) | `allowAll` | MSP uses `promptUnmatched` or `denyUnmatched` with the `:ask-me` profile. The CLI starts without `--disable-sandbox` and `--trust-workspace`. |

On Codex and Muse, explicit approval policies take precedence over `native_permissions = Some("inherit".into())`. With approvals omitted, `inherit` preserves native permission settings. Operations that the agent can run without approval may still execute. Use a separate sandbox for filesystem or network isolation.

In host mode, follow `session.raw_events(Some(&session.start()))` while the turn runs. Waiting only for the turn to finish can leave a tool blocked. Read the native `ToApp` request with `approval_of`, show the action and choices, then call `session.answer_approval` with the **request ID**. The tool call ID may differ. `session.features().approvals` reports whether this control is active.

- `ApprovalDecision::AllowOnce` selects a single one-time grant. For a Codex permission profile it grants only the requested network and filesystem fields for that turn.
- `Reject { reason }` refuses the request. Muse forwards nonblank feedback only when the selected choice accepts it. `Cancel` uses the native cancellation option when available.
- `Option { option_id }` selects an exact native ID and may grant lasting permissions. An unavailable or ambiguous choice leaves the request pending. Muse records a host answer once the separate `approval/decide` command is accepted.
- Remove a prompt when you receive `AppRequestCancelled` or an answer, and clear remaining prompts on exit. A runtime can withdraw a request while the user is deciding.

### Native OpenCode sessions

Use `oar::runtimes::opencode::experimental_opencode_list_sessions` with an executable installation and `OpencodeSessionListOptions`. The query initializes a short-lived ACP process and requests one page without opening a conversation. `cwd` selects both the startup directory and native filter. Omitting it leaves the filter unset.

Pass `page.next_cursor.flatten()` back as `cursor` until it is `None`. The page and its sessions preserve vendor extensions in `native`. `OpencodeSessionListOutcome::Unsupported` distinguishes a missing listing endpoint or unsupported installation from a failed query. The default 60-second deadline covers the startup queue, handshake and list request. See the [session-list tests](tests/opencode_sessions.rs).

### Native Codex history and controls

The `oar::runtimes::codex` module provides `experimental_codex_list_threads`, `experimental_codex_read_thread`, `experimental_codex_list_thread_turns` and `experimental_codex_list_thread_items`. These queries open a short-lived app-server without resuming a thread. Each list call returns one page. Pass its opaque cursor to the next call. For nullable options, `None` omits a field and `Some(None)` sends explicit null. Unknown response fields are preserved in `native`.

For a live session, `experimental_codex_native(&session)` returns a channel on the existing connection. For example, `channel.request("thread/loaded/list", None).await?` records the request and reply in the session. Native methods may mutate state and use the session's permissions. Only forward methods and arguments you trust.

### Handling session errors

- `Error::ModelConfirmation` keeps the requested and reported model IDs and any catalog selector IDs. An absent catalog and an empty catalog have different meanings.
- `Error::ResumeCwd` includes the session ID, the requested and saved directories, and a `ResumeCwdReason`. `Error::RuntimeFailure` can include a code, credential problem, HTTP status and redacted native evidence.
- An interrupted transport rejects pending controls with `RejectionCode::RuntimeExited`. If `dispose()` returns an error, callers can retry it. Concurrent callers share one attempt.
- Login hosts with a separate UI can override `ProviderLoginInteraction::prompt_with_signal`. Its token is cancelled when the prompt finishes or is dismissed. Synchronous cancellation inside `on_event` takes priority over an interaction error.

## Runtime integrations

Building the crate and running the Rust library or CLI requires no Node.js installation. OAR starts vendor executables or calls host-provided Rust implementations. The crate contains no JavaScript SDK or embedded JavaScript. An external vendor CLI or its installer can have its own prerequisites, including npm. Check the vendor distribution before use.

The [catalog](assets/catalog.json) lists 25 identifiers. Supported operations depend on the adapter and installed version. See the [upstream runtime matrix](../../docs/spec/runtime-matrix.md) and the Rust-specific limits below.

| Selection | Runtime identifiers |
| --- | --- |
| `default_runtimes()` | `antigravity`, `bottega`, `claude`, `codex`, `codebuddy`, `devin`, `factory`, `grok`, `kimi`, `muse`, `opencode`, `pi`, `qwen`, `qoder` |
| Community factories | `bub`, `cybion`, `dim`, `fx`, `minimax-code`, `morph`, `oi`, `vibe` |
| Host configuration required | `cursor`, `dsh`, `pi-durable` |

- **Pi** uses the installed `pi --mode rpc` executable. Set `OAR_PI_BIN` to select a binary. The SDK, JavaScript extensions supplied by OAR, SDK provider registry, host MCP registration, user configuration exclusion and request capture are unavailable. The CLI supports model and command discovery. The separate `create_pi_cli_provider_auth` entry point handles the supported official CLI sign-in flow.
- **Bottega** uses an installed executable (`OAR_BOTTEGA_BIN`) or an explicit `BottegaChildProcess` recipe. No package prefix is scanned for an SDK.
- **Cursor** requires an implementation of the Rust `CursorSdk` trait passed to `CursorRuntimeOptions::host`. There is no default Cursor CLI integration.
- **DSH** requires `--features dsh-sqlite` and a host-supplied protocol-v1 Cordis plugin. Set `OAR_DSH_BRIDGE` to an absolute path to a trusted plugin for `dsh_runtime()` or the CLI. The host is responsible for the plugin and any prerequisites. The Rust package ships no plugin.
- **Pi Durable** takes an `Arc<dyn DurableHarness>`. The host supplies the durable transaction, subscription, catalog and storage implementation. Disposing a session releases its watch.

## Command line

The binary name is `oar`. If you also have the TypeScript CLI, a Cargo invocation selects this implementation unambiguously.

```sh
cargo run --locked --bin oar -- installation --help
cargo run --locked --bin oar -- install codex --plan
cargo run --locked --bin oar -- models codex --json
OAR_CODEX_SANDBOX=read-only cargo run --locked --bin oar -- \
  run codex "Explain the build" --json --record ./example.jsonl
```

The commands are `installation`, `install`, `upgrade`, `account`, `models`, `inventory`, `run`, `dictation` and `mcp`. The final two examples above require an installed runtime. A model turn can incur provider fees. Install, upgrade, login, logout and reset operations can modify local or account state. Inspect command help before using them.

### Install an external CLI

Use `oar install pi --plan` or `Runtime::install_plan` to inspect the stages. Planning and discovery can run local probes such as `npm prefix -g` with a temporary cache. They do not install tools or download packages.

The installer follows [OAR #1632](https://github.com/botiverse/oar/pull/1632). Only an explicit `oar install` or `Runtime::install` can bootstrap Node.js for an external npm CLI. With a compatible system Node.js and a writable npm prefix, the plan uses the vendor's global npm command. Otherwise it can reuse a compatible toolchain, use a private prefix, or download Node.js 24 LTS on supported hosts. OAR verifies the archive against the official SHA-256 manifest before extraction. A mismatch produces `checksum_mismatch` and stops the install. This does not enable JavaScript SDK integrations.

For a managed install, set `OAR_DATA_DIR` to an **absolute** private directory. The Rust installer rejects relative overrides. Defaults are `$XDG_DATA_HOME/oar` or `~/.local/share/oar` on Unix, and `%LOCALAPPDATA%\oar` or `~/AppData/Local/oar` on Windows. The toolchains and CLI launchers live below this root. A managed Pi self-update keeps the same npm prefix and preserves a newer compatible Node.js binding shared by other launchers. Downloads follow up to ten HTTPS redirects. If a partial toolchain blocks publication, OAR preserves nonempty remnants under `toolchains/node/.incomplete-node-*`.

`InstallOptions::on_progress` receives a zero-based stage index, stage count, step, phase and any measured byte, package or percentage counts. Return promptly from the callback. The CLI writes progress to stderr and suppresses it for `--plan` and `--json`.

## Verification

The repository tests use the Rust implementation, upstream recordings, isolated fake executables, temporary homes and local HTTP/WebSocket servers. Node is needed for the subprocess fixtures. Run from this directory in a full repository checkout.

```sh
cargo fmt --all --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features --all-targets
cargo test --locked --all-features --doc
cargo doc --locked --all-features --no-deps
cargo run --locked --example offline
```

The standalone tests run against an isolated PATH without a JavaScript runtime or package manager. They also check that SDK-only options fail before any process starts.

```sh
cargo test --locked --test standalone
```

### Native CLI and SDK integration tests

On Unix, opt-in tests run vendor programs with disposable homes and local providers. The CLI tests resume a conversation in a separate process, check the provider input and compare each JSONL record to the saved voyage. SDK tests exercise busy rejection, queueing, withdrawal when supported, cursor replay, interruption and disposal. The Codex history and control tests use a read-only sandbox. The approval tests use Codex's workspace-write sandbox and verify file creation only after a grant on Codex, CodeBuddy and Grok. Muse uses its built-in `echo` provider to verify both policies, the human reviewer profile, resume and fork. The [MSP fixture](tests/muse_approvals.rs) exercises approval decisions and cancellation. These tests need no provider credentials.

Use absolute paths to trusted installations. The test environment has a minimal `PATH`. For vendor executables distributed as scripts, set `OAR_TEST_NODE_BIN` to the interpreter directory needed by that executable. The versions below identify the local verification setup.

| Test target | Installation environment variable | Version |
| --- | --- | --- |
| `native_codex` | `OAR_TEST_CODEX_BIN` | Codex 0.178.0-alpha.5 |
| `native_messages` | `OAR_TEST_CLAUDE_BIN` | Claude Code 2.1.352 |
| `native_messages` | `OAR_TEST_OPENCODE_V1_BIN` | OpenCode 1.19.4 |
| `native_messages` | `OAR_TEST_OPENCODE_V2_BIN` | OpenCode 2.2.7 |
| `native_clients` | `OAR_TEST_ANTIGRAVITY_BIN` | Antigravity CLI 1.6.1 |
| `native_clients` | `OAR_TEST_GROK_BIN` | Grok 1.0.112 |
| `native_clients` | `OAR_TEST_KIMI_BIN` | Kimi Code 2.10.1 |
| `native_clients` | `OAR_TEST_MUSE_BIN` | Muse Code 1.5.1-R11278.1 |
| `native_clients` | `OAR_TEST_CODEBUDDY_BIN` | CodeBuddy 2.191.3 |
| `native_clients` | `OAR_TEST_QWEN_BIN` | Qwen Code 0.30.6 |
| `native_clients` | `OAR_TEST_BOTTEGA_BIN` | Bottega 0.3.0 |
| `native_clients` | `OAR_TEST_PI_BIN` | Pi CLI 1.9.0 |

Filter by name to run just the clients you have installed.

```sh
export OAR_TEST_CODEX_BIN="$(command -v codex)"
cargo test --locked --test native_codex -- --ignored
export OAR_TEST_OPENCODE_V2_BIN="$(command -v opencode)"
cargo test --locked --test native_messages opencode_v2 -- --ignored
```

Codex, Claude Code, OpenCode v1 and v2, Grok, Kimi and Qwen call a tool hosted by Rust's `serve_mcp_tools`. Tests verify the structured tool events, delivery of the tool result to the local provider, and redaction of the temporary MCP bearer token. OpenCode v2 uses Code Mode for the same call.

The OpenCode tests also check native session listing, resume, model discovery, replacement and appended system instructions. Codex, Claude Code, Grok, Antigravity and OpenCode receive the upstream PNG fixture. The tests check the image content in the local provider request and the file path in the public input record.

### TypeScript comparison

For a direct comparison of session status, turn outcomes, approval prompts, tasks, conversation updates, usage, MCP startup and views, [build the TypeScript reference](scripts/README.md) in the isolated directory. The test reads the same record streams into both implementations and serializes Rust checkpoints between input updates. After setting the environment for all optional tests and preparing the reference, run

```sh
cargo test --locked --test reference_views -- --ignored --nocapture
cargo test --locked --all-features --all-targets -- --include-ignored --test-threads=2
```

The [API map](API.md) checks documented import paths. Projection tests compare recorded frames and generated cases against the matching TypeScript implementation. These tests do not certify every vendor release, platform, live account workflow or model. See [reference regeneration](scripts/README.md) for repeatable updates.
