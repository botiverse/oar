# OAR Rust SDK 与命令行

Rust 包名为 `oar-rs`，代码中使用 `oar`。本实现以 `@botiverse/oar 0.155.4` 的 `f682de81` 为基线，已对齐至 `aea7f20f` 的安装、登录、会话控制、Codex 实验接口和 ACP 审批功能。Rust 版单独管理版本。接口名称和模块归属见 [API 对照表](API.md)。

## 离线运行

需要 Rust 1.88 或更新版本和 Cargo。启用 `dsh-sqlite` 才会编译内置 SQLite。默认构建中的 TLS 依赖仍可能需要 C 工具链。在仓库根目录执行以下命令。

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

## CodeBuddy 工具审批

每次打开或恢复会话时都要重新选择 `SessionOptions::approvals`。内置运行时中，目前只有 CodeBuddy 支持这项配置，其他运行时会在启动前拒绝它。

| 配置 | CodeBuddy 权限模式 | 遇到需要审批的工具调用时 |
| --- | --- | --- |
| `None`（默认） | `bypassPermissions` | 延续无人值守行为，仅限可信目录 |
| `Some(ApprovalPolicy::Host)` | `default` | 等待宿主调用 `Session::answer_approval` |
| `Some(ApprovalPolicy::Decline)` | `dontAsk` | 拒绝执行。若仍收到请求，选择唯一的单次拒绝选项，无法确定时取消 |

显式选择宿主审批或自动拒绝时，OAR 会拒绝冲突的启动参数，包括 `-y`、`--dangerously-skip-permissions`、`--allowedTools` 和 `--subagent-permission-mode`。原生工具中无需审批的操作仍可执行。需要隔离文件系统或网络时，请使用独立沙箱。

宿主模式下，使用 `session.raw_events(Some(&session.start()))` 持续读取记录，并在等待回合结束期间处理审批。把发往 `ToApp` 的原生请求类型和内容交给 `approval_of`，展示动作及原生选项。回答时使用**请求 ID**，工具调用 ID 可能与它不同。

`ApprovalDecision::AllowOnce` 和 `Reject { reason: None }` 只接受无歧义的单次选项。指定 `Option { option_id }` 可以选择原生选项，其中可能包含长期授权。无法匹配时请求继续等待，可以改选或用 `Cancel` 取消。收到 `AppRequestCancelled` 后应移除待审批项。详见[审批测试](tests/acp_approvals.rs)。

## Codex 历史和原生请求

`oar::runtimes::codex` 模块提供 `experimental_codex_list_threads`、`experimental_codex_read_thread`、`experimental_codex_list_thread_turns` 和 `experimental_codex_list_thread_items`。查询使用独立的短时 app-server，不会恢复会话。列表接口每次只返回一页，翻页时把游标原样传回。可空选项用 `None` 表示省略字段，`Some(None)` 表示显式传入 null。未识别的返回字段保留在 `native` 中。

对于已打开的 Codex 会话，`experimental_codex_native(&session)` 返回复用当前连接的通道。调用 `channel.request("thread/loaded/list", None).await?` 后，请求和回复都会进入会话记录。原生方法可以使用会话权限并修改状态，请仅转发可信的方法和参数。

## 错误处理

- `Error::ModelConfirmation` 提供请求与实际报告的模型标识，以及可用的目录候选标识。未读取目录和目录为空可以区分。
- `Error::ResumeCwd` 提供会话标识、请求目录、已保存目录和具体原因。`Error::RuntimeFailure` 可附带错误码、凭据问题、HTTP 状态及脱敏后的厂商诊断。
- 运行时退出时，等待中的控制请求会收到 `RejectionCode::RuntimeExited`。若 `dispose()` 返回错误，可以再次调用。并发调用会共享同一次关闭结果。
- 登录界面可实现 `ProviderLoginInteraction::prompt_with_signal`。输入结束或提示框被关闭时，SDK 会取消本次提示的令牌。`on_event` 同步取消并报错时，登录结果优先返回 `Cancelled`。

## 运行时与权限

默认注册表包含 14 个运行时，另有 8 个社区运行时。Cursor、DSH 和 Pi Durable 需要宿主提供实现或配置。完整列表见[运行时说明](README.md#runtime-integrations)。

Rust 库和命令行工具的构建、启动都不需要 Node.js。发布包不包含 JavaScript 或厂商 SDK。厂商命令行程序需要单独安装，它们自身可能依赖解释器或 npm。

- Pi 使用 `pi --mode rpc`，通过 `OAR_PI_BIN` 选择可执行文件。未接入 Pi JavaScript SDK，不支持依赖该 SDK 或扩展的提供商注册表、宿主 MCP 注册、用户配置排除和请求捕获。
- Bottega 使用 `OAR_BOTTEGA_BIN` 或宿主明确指定的子进程命令。
- Cursor 只接受宿主实现的 Rust `CursorSdk` 接口。Pi Durable 通过 `DurableHarness` 连接宿主的持久化服务。
- DSH 默认关闭。编译时加上 `--features dsh-sqlite`，宿主需将 `OAR_DSH_BRIDGE` 指向可信的协议 v1 插件绝对路径，插件及其依赖由宿主负责。

**请注意 Codex 权限。** 上游兼容默认值包含 `approvalPolicy = "never"` 和 `danger-full-access`。可设置 `OAR_CODEX_SANDBOX=read-only`，或设置 `SessionOptions::native_permissions` 为 `Some("inherit".into())` 继承厂商权限策略。仅在可信的目录运行代理。

## 安装外部命令行工具

通过 `oar install pi --plan` 或 `Runtime::install_plan` 检查安装步骤。探测和规划可能使用临时缓存执行 `npm prefix -g` 等本地查询，不会下载或安装软件。用 `OAR_<RUNTIME>_BIN` 指定程序时，请使用绝对路径或单独的程序名。探测会忽略相对 PATH 项，不会把当前工作目录当作用户主目录。

安装流程跟进了 [OAR #1632](https://github.com/botiverse/oar/pull/1632)。只有显式调用 `oar install` 或 `Runtime::install` 安装 npm 分发的外部 CLI，才可能触发 Node.js 自举。系统工具链兼容且 npm 全局目录可写时，使用厂商提供的 npm 安装命令。否则可复用兼容工具链、切换到用户目录，或在支持的平台下载 Node.js 24 LTS。解压前会比对官方 SHA-256 清单，校验不符会返回 `checksum_mismatch` 并停止。厂商的 JavaScript SDK 仍不受支持。

如需指定托管安装位置，请将 `OAR_DATA_DIR` 设置为用户私有目录的**绝对路径**。Rust 安装器拒绝相对路径。Unix 默认使用 `$XDG_DATA_HOME/oar` 或 `~/.local/share/oar`，Windows 使用 `%LOCALAPPDATA%\oar` 或 `~/AppData/Local/oar`。托管的 Pi 自更新沿用原有 npm 目录，并保留共享启动器绑定的较新兼容 Node.js 版本。下载最多跟随十次 HTTPS 重定向。若旧的半成品目录妨碍安装，非空内容会保存在 `toolchains/node/.incomplete-node-*`。

通过 `InstallOptions::on_progress` 观察从零开始的阶段索引、阶段总数、当前步骤、状态和实际测得的字节数、包数或百分比。回调同步运行，请尽快返回。命令行将进度写入标准错误流，`--plan` 和 `--json` 模式不输出进度。

## 等待排队消息

`await_turn_end(after_seq, input_id)` 默认等待指定位置之后的第一个根回合结束。收到带输入标识的排队和开始事件时，SDK 才能排除中间的其他回合。Codex 的持久化队列不提供这一对事件。在上一轮仍运行时调用 `queue()`，应先观察上一轮根会话的 `TurnEnded` 记录，再用这条记录的 `seq` 等待下一轮。可参考[会话控制测试](tests/common/native.rs)。

## 验证

在完整 Git 仓库的 `packages/oar-rs` 目录运行下列命令。`standalone` 测试可以单独运行，无需 Node.js。全量测试会使用仓库中的 Node.js 模拟进程。

```sh
cargo test --locked --test standalone
cargo test --locked --all-features --all-targets
cargo test --locked --doc
```

[可选集成测试](README.md#native-cli-and-sdk-integration-tests) 在临时主目录运行 Codex、Claude Code、OpenCode 1.x 和 2.x、Grok、Antigravity、Kimi Code、CodeBuddy、Qwen Code、Pi CLI 和 Bottega，使用本机模拟模型。测试覆盖跨进程续聊、逐条核对 CLI 输出与录像、队列控制、游标重放、中止和释放。CodeBuddy 测试用临时目录中的文件验证审批结果。部分客户端还会检查图片和系统提示词是否送达模型。Codex、Claude、OpenCode 两个版本、Grok、Kimi 和 Qwen 还会调用 Rust 提供的本地 MCP 工具，验证工具事件、结果回传和授权值脱敏。测试无需真实账号或模型密钥。

[生成 TypeScript 对照环境](scripts/README.md) 后，还可执行 `cargo test --locked --test reference_views -- --ignored --nocapture`。该测试让 Rust 和同一提交的 TypeScript 读取相同记录，比较会话状态、输入更新顺序、回合结果、审批请求、任务、用量和对话视图。

这些验证覆盖了代码中列出的场景。实际厂商版本、操作系统、账号登录流程和云端模型仍可能存在差异。
