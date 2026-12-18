# OAR Rust SDK 与命令行

Rust 包名为 `oar-rs`，代码中使用 `oar`。本实现对照当前仓库的 TypeScript 版 `@botiverse/oar 0.155.4`，对应提交 `f682de81`。Rust 版单独管理版本。接口名称和模块归属见 [API 对照表](API.md)。

## 离线运行

需要 Rust 1.88 或更新版本和 Cargo。只有启用 `dsh-sqlite` 时才会编译内置 SQLite，需要相应的 C 工具链。在仓库根目录执行以下命令。

```sh
cd packages/oar-rs
cargo run --locked --example offline
cargo run --locked --bin oar -- --help
```

[离线示例](examples/offline.rs) 使用脚本运行时执行一轮对话，把原始记录写入内存，再回放并校验输出。它不需要模型账号、密钥或 Node.js。首次构建时 Cargo 可能需要联网下载依赖。

## 接入现有 Rust 工程

在另一个工程的 `Cargo.toml` 添加路径依赖。下面假设两个工程的目录相邻。

```toml
[dependencies]
oar = { package = "oar-rs", path = "../oar/packages/oar-rs" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

实际调用前，先安装对应的厂商运行时，在可信目录下按需配置权限。下面的示例使用只读 Codex 沙箱。真实模型请求可能产生费用。

```rust
use oar::{Result, SessionOptions, codex_runtime};

#[tokio::main]
async fn main() -> Result<()> {
    let options = SessionOptions::new(std::env::current_dir()?)
        .env("OAR_CODEX_SANDBOX", "read-only");
    let session = codex_runtime().open(options).await?;
    let run = session.prompt_and_wait("概括这个仓库的测试结构").await;
    session.dispose().await?;
    let run = run?;
    run.control().ensure_accepted()?;
    println!("{}", run.text());
    println!("{:?}", run.outcome());
    Ok(())
}
```

- `Session::prompt` 只等待运行时确认收到了请求。`prompt_and_wait` 会等到回合结束，`run` 可以附加超时和取消信号。请同时检查控制请求结果与回合结果。
- `session.events(Some(&session.start()))` 从头回放并跟随事件。`session.cursor()` 保存当前位置。`session.raw_events` 和 `session.records` 保留底层请求、响应与原生事件。
- `Runtime::session_capabilities` 根据具体安装版本给出能力声明。并非每个运行时都能插话、分叉、压缩、处理图片、查询配额或接受人工回答。
- 结束后执行 `session.dispose().await`。`oar-voyage/3` 记录会过滤已知敏感字段，但还可能包含源代码、图片、输入和工具输出，请妥善保管。

## 运行时与权限

默认注册表包含 14 个运行时，另有 8 个社区运行时。Cursor、DSH 和 Pi Durable 需要宿主提供实现或配置。完整列表见[运行时说明](README.md#runtime-integrations)。

Rust 库和命令行工具的构建、启动都不需要 Node.js。发布包不包含 JavaScript 或厂商 SDK。厂商命令行程序需要单独安装，它们自身可能依赖解释器或 npm。

- Pi 使用 `pi --mode rpc`，通过 `OAR_PI_BIN` 选择可执行文件。未接入 Pi JavaScript SDK，不支持依赖该 SDK 或扩展的提供商注册表、宿主 MCP 注册、用户配置排除和请求捕获。
- Bottega 使用 `OAR_BOTTEGA_BIN` 或宿主明确指定的子进程命令。
- Cursor 只接受宿主实现的 Rust `CursorSdk` 接口。Pi Durable 通过 `DurableHarness` 连接宿主的持久化服务。
- DSH 默认关闭。编译时加上 `--features dsh-sqlite`，宿主需将 `OAR_DSH_BRIDGE` 指向可信的协议 v1 插件绝对路径，插件及其依赖由宿主负责。

**请注意 Codex 权限。** 上游兼容默认值包含 `approvalPolicy = "never"` 和 `danger-full-access`。可设置 `OAR_CODEX_SANDBOX=read-only`，或设置 `SessionOptions::native_permissions` 为 `Some("inherit".into())` 继承厂商权限策略。仅在可信的目录运行代理。

## 等待排队消息

`await_turn_end(after_seq, input_id)` 默认等待指定位置之后的第一个根回合结束。收到带输入标识的排队和开始事件时，SDK 才能排除中间的其他回合。Codex 的持久化队列不提供这一对事件。在上一轮仍运行时调用 `queue()`，应先观察上一轮根会话的 `TurnEnded` 记录，再用这条记录的 `seq` 等待下一轮。可参考[会话控制测试](tests/common/native.rs)。

## 验证

在完整 Git 仓库的 `packages/oar-rs` 目录运行下列命令。`standalone` 测试可以单独运行，无需 Node.js。全量测试会使用仓库中的 Node.js 模拟进程。

```sh
cargo test --locked --test standalone
cargo test --locked --all-features --all-targets
cargo test --locked --doc
```

[可选集成测试](README.md#native-cli-and-sdk-integration-tests) 在临时主目录运行 Codex、Claude Code、OpenCode 1.x 和 2.x、Grok、Antigravity、Kimi Code、Qwen Code、Pi CLI 和 Bottega，使用本机模拟模型。测试覆盖跨进程续聊、逐条核对 CLI 输出与录像、队列控制、游标重放、中止和释放。部分客户端还会检查图片和系统提示词是否送达模型。Codex、Claude、OpenCode 两个版本、Grok、Kimi 和 Qwen 还会调用 Rust 提供的本地 MCP 工具，验证工具事件、结果回传和授权值脱敏。测试无需真实账号或模型密钥。

[生成 TypeScript 对照环境](scripts/README.md) 后，还可执行 `cargo test --locked --test reference_views -- --ignored --nocapture`。该测试让 Rust 和同一提交的 TypeScript 读取相同记录，比较会话状态、输入更新顺序、回合结果、任务、用量和对话视图。

这些验证覆盖了代码中列出的场景。实际厂商版本、操作系统、账号登录流程和云端模型仍可能存在差异。
