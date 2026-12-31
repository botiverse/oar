use super::*;
use clap::{Args, Parser, Subcommand, ValueEnum};
#[derive(Parser)]
#[command(
    name = "oar",
    version,
    about = "Open Agent Runtime — run coding agents through their native interfaces",
    after_help = "Examples\n  oar installation\n  oar install codex --plan\n  oar account login claude\n  oar account usage\n  oar models codex --json\n  oar run codex \"Summarize this repository\""
)]
pub(super) struct Cli {
    #[command(subcommand)]
    pub command: Command,
}
#[derive(Subcommand)]
pub(super) enum Command {
    /// Show installed versions and paths without reading account state
    Installation(Selection),
    /// Install a runtime with its vendor's installer
    Install {
        runtime: String,
        /// Only show the steps and prerequisites
        #[arg(long)]
        plan: bool,
        /// Release line, e.g. v1 or v2 for OpenCode
        #[arg(long)]
        line: Option<String>,
        #[command(flatten)]
        output: Output,
    },
    /// Check for or apply runtime updates, in order
    Upgrade {
        #[arg(default_value = "all")]
        runtime: String,
        /// Only check versions
        #[arg(long)]
        check: bool,
        #[command(flatten)]
        output: Output,
    },
    /// Manage accounts and inspect usage
    Account {
        #[command(subcommand)]
        sub: Account,
    },
    /// List the models an installed runtime offers in a trusted working directory
    Models {
        #[command(flatten)]
        selection: Selection,
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
    /// Read a native workspace inventory as JSON
    Inventory {
        #[arg(value_enum)]
        kind: Inventory,
        #[command(flatten)]
        selection: Selection,
        #[arg(long)]
        cwd: Option<PathBuf>,
    },
    /// Run one turn and print progress or JSONL records
    Run(Box<Run>),
    /// List speech sources or transcribe a 16 kHz mono PCM16 WAV without sending a turn
    Dictation {
        runtime: String,
        wav: Option<PathBuf>,
        #[arg(long)]
        source: Option<String>,
        #[arg(long,value_parser=["host-local","cloud","unknown"])]
        location: Option<String>,
    },
    /// Serve the subagent MCP tools over stdio
    Mcp {
        #[arg(long, value_name = "IDS")]
        runtimes: Option<String>,
        #[arg(long, default_value_t = 4)]
        max_running: usize,
        #[arg(long, default_value_t = 1)]
        max_depth: usize,
        #[arg(long)]
        cwd: Option<PathBuf>,
        #[arg(long)]
        log_dir: Option<PathBuf>,
    },
}
#[derive(Subcommand)]
pub(super) enum Account {
    /// Sign in through a runtime's native login. Ctrl-C cancels
    Login {
        runtime: String,
        #[command(flatten)]
        output: Output,
    },
    /// Sign out through a runtime's native logout
    Logout {
        runtime: String,
        #[command(flatten)]
        output: Output,
    },
    /// Report who is signed in
    Status(Selection),
    /// Report account usage windows, plans and resets
    Usage(Selection),
}
#[derive(Args)]
pub(super) struct Selection {
    /// Runtime id, or all registered runtimes
    #[arg(default_value = "all")]
    pub runtime: String,
    #[command(flatten)]
    pub output: Output,
}
#[derive(Args)]
pub(super) struct Output {
    /// Print the structured result as JSON
    #[arg(long)]
    pub json: bool,
    /// Per-runtime time limit in milliseconds
    #[arg(long,value_name="MS",value_parser=duration)]
    pub timeout: Option<Duration>,
}
fn duration(v: &str) -> std::result::Result<Duration, String> {
    v.parse::<u64>()
        .ok()
        .filter(|ms| *ms > 0 && *ms <= i32::MAX as u64)
        .map(Duration::from_millis)
        .ok_or_else(|| {
            "--timeout must be a positive integer number of milliseconds, at most 2147483647".into()
        })
}
#[derive(Clone, Copy, ValueEnum)]
pub(super) enum Inventory {
    Skills,
    Commands,
    Mcps,
    Tools,
}
impl From<Inventory> for InventoryKind {
    fn from(k: Inventory) -> Self {
        match k {
            Inventory::Skills => Self::Skills,
            Inventory::Commands => Self::Commands,
            Inventory::Mcps => Self::McpServers,
            Inventory::Tools => Self::Tools,
        }
    }
}
#[derive(Args)]
pub(super) struct Run {
    pub runtime: String,
    pub prompt: String,
    /// Native model identifier
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub effort: Option<String>,
    #[arg(long)]
    pub service_tier: Option<String>,
    /// Resume a native session by id
    #[arg(long)]
    pub resume: Option<String>,
    /// Stream JSONL session records
    #[arg(long)]
    pub json: bool,
    /// Read stdio or HTTP MCP servers from a JSON file
    #[arg(long)]
    pub mcp_config: Option<PathBuf>,
    #[arg(long, conflicts_with = "system_prompt_file")]
    pub system_prompt: Option<String>,
    #[arg(long)]
    pub system_prompt_file: Option<PathBuf>,
    #[arg(long, conflicts_with = "append_system_prompt_file")]
    pub append_system_prompt: Option<String>,
    #[arg(long)]
    pub append_system_prompt_file: Option<PathBuf>,
    /// Write an oar-voyage/3 JSONL log
    #[arg(long)]
    pub record: Option<PathBuf>,
    /// One or more image files to send with the prompt
    #[arg(long,num_args=1..,action=clap::ArgAction::Append,value_name="FILE")]
    pub image: Vec<PathBuf>,
    /// Trusted session working directory
    #[arg(long)]
    pub cwd: Option<PathBuf>,
}
