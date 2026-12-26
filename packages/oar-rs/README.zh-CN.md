# OAR for Rust

<div align="center">
  <img src="../../assets/logo.png" alt="OAR 标志" width="120">
</div>

**Open Agent Runtime** 让 Rust 应用用同一套接口调用不同的编程助手。你可以启动会话，实时显示回复和工具调用，在执行中追加要求，之后再接着上次的对话继续。切换助手时，只需更换运行时 ID。

[English](README.md) · [接入 Rust](#接入-rust) · [命令行](#命令行) · [SDK 指南](docs/guide.zh-CN.md) · [上游 OAR](https://github.com/botiverse/oar)

## 支持的运行时

`default_runtimes()` 内置 14 个运行时。点击图标可查看各自的安装方式、协议和能力。Rust SDK 和命令行本身无需 Node.js，部分厂商的可执行程序另有依赖。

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

登录 Muse 前，请先了解 [Contributor 模式](../../docs/runtimes/muse.md#login-logout-contributor-mode-and-account-usage)。Pi 通过已安装的命令行程序使用 RPC，Bottega 通过可执行程序启动。各厂商 SDK 的支持范围见 [Rust 适配说明](docs/guide.zh-CN.md#运行时与权限)。

### 社区运行时

通过各自的工厂函数注册，并提供你的服务地址和凭据。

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

### 需要宿主配置的运行时

Cursor 需要宿主实现 Rust `CursorSdk`，DeepSeek Harness 需要启用 `dsh-sqlite` 并提供 Cordis 插件，Pi Durable 需要实现 `DurableHarness`。

<table>
  <tr>
    <td align="center" width="165"><a href="../../docs/runtimes/cursor.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/cursor-on-dark.svg"><img src="../oar/assets/brands/cursor-on-light.svg" width="32" height="32" alt=""></picture><br>Cursor</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/dsh.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/dsh-on-dark.svg"><img src="../oar/assets/brands/dsh-on-light.svg" width="32" height="32" alt=""></picture><br>DeepSeek Harness</a></td>
    <td align="center" width="165"><a href="../../docs/runtimes/pi-durable.md"><picture><source media="(prefers-color-scheme: dark)" srcset="../oar/assets/brands/pi-durable-on-dark.svg"><img src="../oar/assets/brands/pi-durable-on-light.svg" width="32" height="32" alt=""></picture><br>Pi Durable</a></td>
  </tr>
</table>

## 接入 Rust

使用 Rust 1.88 或更新版本。若应用与 OAR 仓库放在同一个父目录中，可以直接使用路径依赖。

```toml
[dependencies]
oar = { path = "../oar/packages/oar-rs" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

下面的示例实时显示主会话的文字，把工具调用单独写到标准错误流。运行前请先安装并登录 Codex，在可信目录执行。真实模型调用可能产生费用。Codex 默认允许完全访问，因此示例显式启用了只读沙箱。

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

    let run = session.prompt_and_wait("解释这个项目如何运行测试。").await;
    session.dispose().await?;
    let run = run?;
    run.control().ensure_accepted()?;
    eprintln!("{:?}", run.outcome());
    Ok(())
}
```

- **跟踪对话**　`events` 提供带序号和代理路径的事件，`raw_events` 保留原生记录。保存 `session.id()` 后，可以在支持恢复的运行时继续对话。
- **控制回合**　`deliver` 可以插话或排队，`withdraw` 撤回排队输入，`abort` 中断当前任务。界面可通过 `session.features()` 确认哪些操作可用。
- **切换模型**　在 Codex 0.133.0 及以上版本中，可以在两轮对话之间用 [`session.configure`](docs/guide.zh-CN.md#在回合之间切换-codex-设置) 更换模型和推理强度，保留当前会话。
- **接入工具**　通过 `serve_mcp_tools` 提供应用内的工具，或用 `agents::create_subagents` 将工作交给其他助手。详见 [SDK 指南](docs/guide.zh-CN.md#会话)。
- **回放记录**　[离线示例](examples/offline.rs) 用脚本模拟一轮对话，保存记录，再从中还原回复。无需安装任何助手，也无需登录或提供模型密钥。

```sh
cd packages/oar-rs
cargo run --locked --example offline
```

### 工具审批

Claude Code 2.1.274 及以上版本、Qwen Code 0.26.0 及以上版本、CodeBuddy、Codex、Grok 和 Muse 支持宿主审批 `ApprovalPolicy::Host` 和自动拒绝 `ApprovalPolicy::Decline`。其他内置运行时会拒绝显式审批配置。助手仍可执行无需审批的操作，接入前请先查看[默认权限和沙箱设置](docs/guide.zh-CN.md#工具审批)。

## 不打开会话也能做什么

设置页可以直接查询本机安装了哪些助手，以及它们的版本。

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

你还可以查询[模型与运行时能力](../../docs/spec/runtime-matrix.md)、账号用量和已配置的工具。查看 [OpenCode 会话列表](docs/guide.zh-CN.md#opencode-原生会话列表)或 [Codex 历史记录](docs/guide.zh-CN.md#codex-历史和原生请求)也无需恢复对话。

## 命令行

```sh
cargo install --locked --path packages/oar-rs
oar installation
oar install codex --plan
oar models codex --json
OAR_CODEX_SANDBOX=read-only oar run codex "解释这个项目的构建流程" --record run.jsonl
```

`--plan` 只预览安装步骤。最后一条命令会调用模型，写出的会话日志可能包含私密内容。用 `oar --help` 查看 `account`、`inventory`、`dictation` 和 `mcp` 等命令。

## 验证

运行 `cargo test --locked --manifest-path packages/oar-rs/Cargo.toml --test standalone` 即可验证无 JavaScript 环境下的行为。全量测试使用 Node.js 24 启动模拟进程。详见[测试命令](docs/guide.zh-CN.md#验证)、[真实 CLI 验证](docs/guide.md#native-cli-and-sdk-integration-tests)与 [TypeScript 对照](scripts/README.md)。

## 文档

- [Rust SDK 指南](docs/guide.zh-CN.md) · [示例](examples) · [TypeScript 与 Rust API 对照表](API.md)
- [记录流](../../docs/spec/record-stream.md) · [运行时能力表](../../docs/spec/runtime-matrix.md) · [上游设计](../../docs/design/README.md)

Rust 包与命令行跟随 [OAR v0.155.4](https://github.com/botiverse/oar/releases/tag/v0.155.4)，另含上游截至 [`5b2abec5`](https://github.com/botiverse/oar/commit/5b2abec5bc226c8660e2b4a377a5a51922b688a2) 的部分更新。[Apache-2.0](LICENSE) · [版权说明](NOTICE)
