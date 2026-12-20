# OAR for Rust

<div align="center">
  <img src="../../assets/logo.png" alt="OAR logo" width="120">
</div>

**Open Agent Runtime** gives Rust applications one interface for coding agents. Start a session, stream text and tool calls, steer a running turn, and resume the conversation later. Switch agents by changing the runtime ID.

[中文](README.zh-CN.md) · [Library](#library) · [CLI](#cli) · [SDK guide](docs/guide.md) · [Upstream OAR](https://github.com/botiverse/oar)

## Supported runtimes

These 14 agents are in `default_runtimes()`. Select an icon for the agent's protocol, setup and capabilities. The Rust SDK and CLI run without Node.js. Individual vendor executables may need it.

<table>
  <tr>
    <td align="center" width="112"><a href="../../docs/runtimes/antigravity.md"><img src="../oar/assets/brands/antigravity.svg" width="32" height="32" alt=""><br>Antigravity</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/bottega.md"><img src="../oar/assets/brands/bottega.svg" width="32" height="32" alt=""><br>Bottega</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/claude.md"><img src="../oar/assets/brands/claude.svg" width="32" height="32" alt=""><br>Claude Code</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/codebuddy.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/codebuddy-on-dark.svg"><img src="../oar/assets/brands/codebuddy-on-light.svg" width="32" height="32" alt=""></picture><br>CodeBuddy Code</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/codex.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/codex-on-dark.svg"><img src="../oar/assets/brands/codex-on-light.svg" width="32" height="32" alt=""></picture><br>Codex</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/devin.md"><img src="../oar/assets/brands/devin.svg" width="32" height="32" alt=""><br>Devin</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/factory.md"><img src="../oar/assets/brands/factory.svg" width="32" height="32" alt=""><br>Factory Droid</a></td>
  </tr>
  <tr>
    <td align="center" width="112"><a href="../../docs/runtimes/grok.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/grok-on-dark.svg"><img src="../oar/assets/brands/grok-on-light.svg" width="32" height="32" alt=""></picture><br>Grok Build</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/kimi.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/kimi-on-dark.svg"><img src="../oar/assets/brands/kimi-on-light.svg" width="32" height="32" alt=""></picture><br>Kimi Code</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/muse.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/muse-on-dark.svg"><img src="../oar/assets/brands/muse-on-light.svg" width="32" height="32" alt=""></picture><br>Muse Code</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/opencode.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/opencode-on-dark.svg"><img src="../oar/assets/brands/opencode-on-light.svg" width="32" height="32" alt=""></picture><br>OpenCode</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/pi.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/pi-on-dark.svg"><img src="../oar/assets/brands/pi-on-light.svg" width="32" height="32" alt=""></picture><br>Pi</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/qoder.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/qoder-on-dark.svg"><img src="../oar/assets/brands/qoder-on-light.svg" width="32" height="32" alt=""></picture><br>Qoder</a></td>
    <td align="center" width="112"><a href="../../docs/runtimes/qwen.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/qwen-on-dark.svg"><img src="../oar/assets/brands/qwen-on-light.svg" width="32" height="32" alt=""></picture><br>Qwen Code</a></td>
  </tr>
</table>

Before connecting a Muse account, read the [Contributor mode disclosure](../../docs/runtimes/muse.md#login-logout-contributor-mode-and-account-usage). Pi uses its installed RPC client and Bottega uses an executable. See the [Rust adapter notes](docs/guide.md#runtime-integrations) for vendor SDK limitations.

### Community runtimes

Add these factories explicitly with your deployment and credentials.

<table>
  <tr>
    <td align="center" width="165"><a href="../../docs/runtimes/bub.md"><img src="../oar/assets/brands/bub.svg" width="32" height="32" alt=""><br>Bub</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/cybion.md"><img src="../oar/assets/brands/cybion.svg" width="32" height="32" alt=""><br>Cybion</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/dim.md"><img src="../oar/assets/brands/dim.svg" width="32" height="32" alt=""><br>Dim</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/fx.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/fx-on-dark.svg"><img src="../oar/assets/brands/fx-on-light.svg" width="32" height="32" alt=""></picture><br>fx</a></td>
  </tr>
  <tr>
    <td align="center" width="165"><a href="../../docs/runtimes/minimax-code.md"><img src="../oar/assets/brands/minimax-code.svg" width="32" height="32" alt=""><br>MiniMax Code</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/morph.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/morph-on-dark.svg"><img src="../oar/assets/brands/morph-on-light.svg" width="32" height="32" alt=""></picture><br>Mister Morph</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/oi.md"><img src="../oar/assets/brands/oi.svg" width="32" height="32" alt=""><br>oi</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/vibe.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/vibe-on-dark.svg"><img src="../oar/assets/brands/vibe-on-light.svg" width="32" height="32" alt=""></picture><br>Mistral Vibe</a></td>
  </tr>
</table>

### Runtime integrations

These three integrations need a host implementation. Cursor requires a Rust `CursorSdk`, DeepSeek Harness requires `dsh-sqlite` and a Cordis plugin, and Pi Durable requires a `DurableHarness`.

<table>
  <tr>
    <td align="center" width="165"><a href="../../docs/runtimes/cursor.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/cursor-on-dark.svg"><img src="../oar/assets/brands/cursor-on-light.svg" width="32" height="32" alt=""></picture><br>Cursor</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/dsh.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/dsh-on-dark.svg"><img src="../oar/assets/brands/dsh-on-light.svg" width="32" height="32" alt=""></picture><br>DeepSeek Harness</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/pi-durable.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/pi-durable-on-dark.svg"><img src="../oar/assets/brands/pi-durable-on-light.svg" width="32" height="32" alt=""></picture><br>Pi Durable</a></td>
  </tr>
</table>

## Library

Use Rust 1.88 or newer. For an application next to the OAR checkout, use a local dependency.

```toml
[dependencies]
oar = { path = "../oar/packages/oar-rs" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

This example streams the root agent's reply and reports tools separately. It needs an installed, signed-in Codex CLI. Model calls may incur charges. Run it in a trusted directory. The example selects a read-only sandbox because the default Codex policy allows unrestricted access.

```rust
use oar::{EventBody, Result, SessionOptions, default_runtimes};

#[tokio::main]
async fn main() -> Result<()> {
    let runtime = default_runtimes().require("codex")?;
    let options = SessionOptions::new(std::env::current_dir()?)
        .env("OAR_CODEX_SANDBOX", "read-only");
    let session = runtime.open(options).await?;

    let root = session.id().to_owned();
    let _events = session.subscribe(None, move |record| {
        if record.is_root(&root) {
            for event in record.events() {
                match event {
                    EventBody::TextDelta { text, .. } => print!("{text}"),
                    EventBody::ToolCallStarted { tool, .. } => eprintln!("[{tool}]"),
                    _ => {}
                }
            }
        }
    })?;

    let run = session.prompt_and_wait("How does this project run its tests?").await;
    session.dispose().await?;
    let run = run?;
    run.control().ensure_accepted()?;
    eprintln!("{:?}", run.outcome());
    Ok(())
}
```

- **Follow a conversation.** `events` gives you typed events with a sequence number and agent path. `raw_events` includes native records. Save `session.id()` to resume where supported.
- **Control a turn.** Use `deliver` to steer or queue, `withdraw` to remove pending input and `abort` to interrupt. Check `session.features()` before showing a control.
- **Change models between turns.** With Codex 0.133.0+, [`session.configure`](docs/guide.md#change-codex-settings-between-turns) can set the model and reasoning effort together on the current thread.
- **Connect tools.** Serve your own tools with `serve_mcp_tools` and delegate work with `agents::create_subagents`. See the [SDK guide](docs/guide.md#working-with-sessions).
- **Replay a run.** [The offline example](examples/offline.rs) records a scripted conversation and reconstructs the reply. It needs no agent, model key or login.

```sh
cd packages/oar-rs
cargo run --locked --example offline
```

### Tool approvals

Claude Code 2.1.274+, Qwen Code 0.26.0+, CodeBuddy, Codex, Grok and Muse support `ApprovalPolicy::Host` and `ApprovalPolicy::Decline`. Other built-ins reject an explicit policy. Agents may perform actions without requesting approval. Review the [defaults and sandbox settings](docs/guide.md#tool-approvals) before enabling an agent.

## Without a session

A settings screen can discover installed agents without starting a conversation.

```rust
use oar::{Result, default_runtimes};

#[tokio::main]
async fn main() -> Result<()> {
    for runtime in default_runtimes().iter() {
        let install = runtime.installation().await?;
        if install.is_available() {
            println!("{} {}", runtime.id, install.version().unwrap_or("?"));
        }
    }
    Ok(())
}
```

Query [models and capabilities](../../docs/spec/runtime-matrix.md), check account usage and inspect configured tools. The SDK also supports [OpenCode session listing](docs/guide.md#native-opencode-sessions) and [Codex history](docs/guide.md#native-codex-history-and-controls) without resuming a session.

## CLI

```sh
cargo install --locked --path packages/oar-rs
oar installation
oar install codex --plan
oar models codex --json
OAR_CODEX_SANDBOX=read-only oar run codex "Explain the build" --record run.jsonl
```

`--plan` previews the install. The last command sends a prompt and writes a session log that may contain private content. Use `oar --help` for all commands, including `account`, `inventory`, `dictation` and `mcp`.

## Verification

Run `cargo test --locked --manifest-path packages/oar-rs/Cargo.toml --test standalone` without a JavaScript runtime. The full suite uses Node.js 24 for test peers. See [test commands](docs/guide.md#verification), [real CLI checks](docs/guide.md#native-cli-and-sdk-integration-tests) and [TypeScript comparisons](scripts/README.md).

## Docs

- [Rust SDK guide](docs/guide.md) · [Examples](examples) · [TypeScript to Rust API map](API.md)
- [Record stream](../../docs/spec/record-stream.md) · [Runtime matrix](../../docs/spec/runtime-matrix.md) · [Upstream design](../../docs/design/README.md)

The crate and CLI follow [OAR v0.155.4](https://github.com/botiverse/oar/releases/tag/v0.155.4), with selected updates through [`82dde9bf`](https://github.com/botiverse/oar/commit/82dde9bfbe4e6833085e49cfcde9e8f3e387084f). [Apache-2.0](LICENSE) · [Notices](NOTICE)
