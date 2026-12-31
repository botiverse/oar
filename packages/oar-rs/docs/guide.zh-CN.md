# Rust SDK 使用指南

[快速开始](../README.zh-CN.md) · [API 对照表](../API.md) · [English](guide.md)

## 会话

- `Session::prompt` 只等待运行时确认收到了请求。`prompt_and_wait` 会等到回合结束，`run` 可以附加超时和取消信号。请同时检查控制请求结果与回合结果。
- `session.events(Some(&session.start()))` 从头回放并跟随事件。`session.cursor()` 保存当前位置。`session.raw_events` 和 `session.records` 保留底层请求、响应与原生事件。
- `Runtime::session_capabilities` 根据具体安装版本给出能力声明。并非每个运行时都能插话、分叉、压缩、处理图片、查询配额或接受人工回答。
- 结束后执行 `session.dispose().await`。`oar-voyage/3` 记录会过滤已知敏感字段，但还可能包含源代码、图片、输入和工具输出，请妥善保管。

## 给退出钩子留出时间

启动运行时前，在宿主环境中设置 `OAR_KILL_GRACE_MS`，默认值为 10,000 毫秒。运行时提前退出就会结束等待。设为 `0` 可跳过等待，空值、负数或无效值会回退到默认值。

关闭空闲的 Claude 会话时，OAR 会关闭标准输入，让 `SessionEnd` 钩子跑完。在 POSIX 系统上，关闭仍在执行任务的 Claude 会话时，OAR 还会向运行时所在进程组发送 SIGTERM。若宿主意外退出，守护进程也会向该进程组发送 SIGTERM 并遵循相同的等待上限。Windows 通过 Job Object 在宿主退出时清理进程。强制停止后，OAR 最多再等 5 秒确认清理结果。

## 在回合之间切换 Codex 设置

Codex app-server 0.133.0 及以上版本支持在同一会话中切换模型和推理强度。等当前回合结束后，用 `session.features().configure` 检查当前版本是否支持。

```rust
if session.features().configure {
    let change = oar::SessionConfiguration::new().model("gpt-5.1").effort("low");
    session.configure(change).await?.ensure_accepted()?;
}
```

可以只设置其中一项，另一项保持不变。Codex 无法清除会话已设置的推理强度，`clear_effort()` 会返回 `unsupported`。回合进行中、输入已排队、目标处于活动状态、正在压缩、队列因中断暂停或上次设置尚未完成时，会返回 `busy`。临时会话在等待确认期间可以接收排队输入，设置请求得到响应后再发送。

`session.model()` 和 `session.effort()` 只根据原生事件更新。根线程回报的值与请求不符时返回 `runtime_refused`，变更在 10 秒内未获确认则返回 `error`。如果所有请求值都与已确认的设置相同，Codex 可以省略通知。

## 工具审批

每次新建、恢复或分叉会话时，均可设置 `SessionOptions::approvals`。`Some(ApprovalPolicy::Host)` 由宿主处理权限请求，`Some(ApprovalPolicy::Decline)` 自动拒绝需要审批的操作。省略时沿用原有策略。除下表所列运行时外，其他内置运行时会在启动前拒绝显式审批配置。

| 运行时 | 默认策略 | 宿主审批和自动拒绝 |
| --- | --- | --- |
| [Claude Code 2.1.274 及以上版本](../tests/claude_approvals.rs) | `--dangerously-skip-permissions` | 使用 `--permission-prompt-tool stdio`。宿主审批启用 `default`，自动拒绝启用 `dontAsk`。同时启用宿主问答时，自动拒绝改用 `default` 并通过标准输入拒绝工具请求 |
| [Qwen Code 0.26.0 及以上版本](../tests/qwen_approvals.rs) | `--approval-mode yolo` | 两种策略都使用 `--approval-mode default`。收到 `can_use_tool` 时，宿主模式等待决定，自动拒绝模式直接返回拒绝。两者都禁止 `--allowed-tools`、`--allowedTools` 等冲突参数 |
| [CodeBuddy](../tests/acp_approvals.rs) | `bypassPermissions` | 分别启用 ACP 的 `default` 和 `dontAsk`，拒绝 `-y`、`--allowedTools` 等冲突参数 |
| [Grok](../tests/acp_approvals.rs) | `--always-approve` 和 `yoloMode` | 分别启用 `default` 和 `dontAsk`，省略 `yoloMode`，拒绝 `--always-approve` 和 `--yolo` |
| [Codex](../tests/codex_approvals.rs) | `approvalPolicy = "never"` 和 `danger-full-access` | app-server v2 启用 `on-request` 和用户审核。默认使用 `workspace-write`，可通过 `OAR_CODEX_SANDBOX=read-only` 收紧权限。`launch_args` 中显式指定的沙箱参数仍然优先 |
| [Muse](../tests/muse_approvals.rs) | `allowAll` | MSP 分别启用 `promptUnmatched` 和 `denyUnmatched`，均使用 `:ask-me` 人工审核配置，启动时不带 `--disable-sandbox` 和 `--trust-workspace` |

Codex 和 Muse 的显式审批策略优先于 `native_permissions = Some("inherit".into())`。省略审批策略时，`inherit` 会保留厂商的权限设置。工具无需审批的操作仍可执行。需要隔离文件系统或网络时，请使用独立沙箱。

宿主模式下，使用 `session.raw_events(Some(&session.start()))` 持续读取记录。只等待回合结束可能导致工具一直等待审批。把发往 `ToApp` 的原生请求类型和内容交给 `approval_of`，展示动作及原生选项，再用**请求 ID** 调用 `session.answer_approval`。工具调用 ID 可能与请求 ID 不同。可通过 `session.features().approvals` 确认是否启用了宿主审批。

- `ApprovalDecision::AllowOnce` 只选择无歧义的单次授权。对于 Codex 的权限申请，仅在当前回合授予请求中的网络和文件系统权限。
- `Reject { reason }` 拒绝请求。Claude Code 和 Qwen Code 只允许单次授权或拒绝，可转交非空拒绝原因，不支持 `Cancel`，也不会修改后续权限。仅当 Muse 的选项允许反馈时，才会转交非空的拒绝原因。`Cancel` 使用运行时提供的取消选项。
- `Option { option_id }` 可以选择指定的原生选项，其中可能包含长期授权。无法匹配时请求继续等待。Muse 接受单独发送的 `approval/decide` 命令后才会记录宿主答复。
- 运行时可能在用户决策期间撤销请求。收到 `AppRequestCancelled` 或答复记录后应移除该项。运行时退出后应清空剩余待审批项。

## OpenCode 原生会话列表

使用可执行文件安装信息和 `OpencodeSessionListOptions` 调用 `oar::runtimes::opencode::experimental_opencode_list_sessions`。查询通过短时 ACP 进程读取一页会话，无需打开对话。`cwd` 同时用作启动目录和原生筛选条件，省略时不传筛选条件。

将 `page.next_cursor.flatten()` 原样作为下一页的 `cursor`，直到值为 `None`。分页及会话的扩展字段保留在 `native` 中。`OpencodeSessionListOutcome::Unsupported` 可区分不支持的安装方式和缺少列表端点的情况。默认超时 60 秒，包含排队、初始化和查询。详见[列表测试](../tests/opencode_sessions.rs)。

## Codex 历史和原生请求

`oar::runtimes::codex` 模块提供 `experimental_codex_list_threads`、`experimental_codex_read_thread`、`experimental_codex_list_thread_turns` 和 `experimental_codex_list_thread_items`。查询使用独立的短时 app-server，不会恢复会话。列表接口每次只返回一页，翻页时把游标原样传回。可空选项用 `None` 表示省略字段，`Some(None)` 表示显式传入 null。未识别的返回字段保留在 `native` 中。

对于已打开的 Codex 会话，`experimental_codex_native(&session)` 返回复用当前连接的通道。调用 `channel.request("thread/loaded/list", None).await?` 后，请求和回复都会进入会话记录。原生方法可以使用会话权限并修改状态，请仅转发可信的方法和参数。

## 错误处理

- `Error::ModelConfirmation` 提供请求与实际报告的模型标识，以及可用的目录候选标识。未读取目录和目录为空可以区分。
- `Error::ResumeCwd` 提供会话标识、请求目录、已保存目录和具体原因。`Error::RuntimeFailure` 可附带错误码、凭据问题、HTTP 状态及脱敏后的厂商诊断。
- 运行时退出时，等待中的控制请求会收到 `RejectionCode::RuntimeExited`。若 `dispose()` 返回错误，可以再次调用。并发调用会共享同一次关闭结果。
- 登录界面可实现 `ProviderLoginInteraction::prompt_with_signal`。输入结束或提示框被关闭时，SDK 会取消本次提示的令牌。`on_event` 同步取消并报错时，登录结果优先返回 `Cancelled`。

## 运行时与权限

默认注册表包含 14 个运行时，另有 8 个社区运行时。Cursor、DSH 和 Pi Durable 需要宿主提供实现或配置。完整列表见[运行时说明](guide.md#runtime-integrations)。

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

`await_turn_end(after_seq, input_id)` 默认等待指定位置之后的第一个根回合结束。收到带输入标识的排队和开始事件时，SDK 才能排除中间的其他回合。Codex 的持久化队列不提供这一对事件。在上一轮仍运行时调用 `queue()`，应先观察上一轮根会话的 `TurnEnded` 记录，再用这条记录的 `seq` 等待下一轮。可参考[会话控制测试](../tests/common/native.rs)。

## 验证

在完整 Git 仓库的 `packages/oar-rs` 目录运行下列命令。`standalone` 测试可以单独运行，无需 Node.js。全量测试会使用仓库中的 Node.js 模拟进程。

```sh
cargo test --locked --test standalone
cargo test --locked --all-features --all-targets
cargo test --locked --doc
```

[可选集成测试](guide.md#native-cli-and-sdk-integration-tests) 在临时主目录运行 Codex、Claude Code、OpenCode 1.x 和 2.x、Grok、Antigravity、Kimi Code、CodeBuddy、Muse Code、Qwen Code、Pi CLI 和 Bottega。测试使用本地模型服务或客户端自带的 `echo` 模式，无需真实账号或模型密钥。

测试覆盖跨进程续聊、CLI 输出与录像逐条比对、排队、游标重放、中止和释放。Claude Code、CodeBuddy、Codex 和 Grok 通过临时项目中的文件验证审批结果。Qwen Code 通过本地 MCP 工具调用次数验证单次允许、拒绝和自动拒绝。Muse 使用真实客户端核对权限配置、恢复和分叉，使用 [MSP 测试进程](../tests/muse_approvals.rs) 验证审批决定和撤销。OpenCode 两个版本均检查原生会话列表与恢复。部分客户端还检查图片、系统提示词和 Rust 提供的本地 MCP 工具。

[生成 TypeScript 对照环境](../scripts/README.md) 后，还可执行 `cargo test --locked --test reference_views -- --ignored --nocapture`。该测试让 Rust 和同一提交的 TypeScript 读取相同记录，比较会话状态、输入更新顺序、回合结果、审批请求、任务、用量和对话视图。

这些验证覆盖了代码中列出的场景。实际厂商版本、操作系统、账号登录流程和云端模型仍可能存在差异。
