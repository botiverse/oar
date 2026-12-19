//! # Open Agent Runtime
//!
//! [`default_runtimes`] contains the built-in agents. Select a [`Runtime`],
//! probe its [`Installation`] and inspect [`Runtime::session_capabilities`]
//! before opening a [`Session`]. Build custom integrations with
//! [`RuntimeBackend`], [`SessionAdapter`] and [`SessionKernel`].
//!
//! ## An offline turn
//!
//! ```rust
//! use oar::{Result, SessionOptions, scripted_runtime};
//!
//! #[tokio::main]
//! async fn main() -> Result<()> {
//!     let runtime = scripted_runtime(|turn| async move {
//!         turn.say("Hello, ");
//!         turn.say(&turn.input);
//!         Ok(())
//!     });
//!     let session = runtime.session(SessionOptions::default()).await?;
//!     let turn = session.prompt_and_wait("OAR").await;
//!     session.dispose().await?;
//!     let turn = turn?;
//!     turn.control().ensure_accepted()?;
//!     assert_eq!(turn.text(), "Hello, OAR");
//!     assert!(turn.outcome().is_some_and(|outcome| outcome.is_completed()));
//!     Ok(())
//! }
//! ```
//!
//! ## An installed agent
//!
//! Use a trusted directory and choose the native tool permissions explicitly.
//! A provider may charge for the turn. The example uses a read-only sandbox.
//!
//! ```rust,no_run
//! use oar::{default_runtimes, PromptRunOptions, Result, SessionOptions};
//! use std::time::Duration;
//!
//! #[tokio::main]
//! async fn main() -> Result<()> {
//!     let runtime = default_runtimes().require("codex")?;
//!     let options = SessionOptions::new(std::env::current_dir()?)
//!         .env("OAR_CODEX_SANDBOX", "read-only");
//!     let session = runtime.open(options).await?;
//!     let turn = session.run("Summarize the tests in this repository.", PromptRunOptions {
//!         timeout: Some(Duration::from_secs(120)),
//!         signal: None,
//!     }).await;
//!     session.dispose().await?;
//!     let turn = turn?;
//!     turn.control().ensure_accepted()?;
//!     println!("{} {:?}", turn.text(), turn.outcome());
//!     Ok(())
//! }
//! ```
//!
//! [`Session::prompt`] waits for admission. [`Session::prompt_and_wait`] also
//! waits for the turn's outcome. [`Session::events`] follows projected events,
//! and [`Session::raw_events`] includes requests, replies and native frames.
//! Start from [`Session::cursor`] to resume later without losing intervening
//! records. [`VoyageRecorder`] and [`read_voyage`] persist and replay the log.
//! Treat logs as private, since they may contain prompts and tool output.
#![forbid(unsafe_code)]
mod approvals;
pub use approvals::*;
pub mod contracts;
pub use contracts::*;
mod error;
pub use error::{Error, ModelConfirmationError, Result, RuntimeDiagnostic};
pub mod observe;
pub use observe::*;
mod options;
pub use options::*;
mod redaction;
pub use redaction::*;
pub mod kernel;
pub use kernel::*;
pub mod session;
pub use session::*;
pub mod testing;
pub use testing::scripted_runtime;
pub mod catalog;
pub use catalog::*;
pub mod installation;
mod process;
pub use installation::*;
pub mod runtimes;
pub use runtimes::{
    QuestionChoice, UserQuestionItem, UserQuestionPrompt, classify_failure, user_question_of,
};
pub mod registry;
pub use registry::*;
mod query;
pub use query::*;
pub mod dictation;
pub use dictation::*;
pub use runtimes::cybion::{CybionOptions, create_cybion_runtime};
mod telemetry;
pub use telemetry::{OpenStep, OpenStepObserver};
pub mod models;
pub use models::*;
pub use runtimes::cursor::{CursorRuntimeOptions, CursorSdk, create_cursor_runtime};
pub use runtimes::durable::{DurableHarness, DurableObservation, create_pi_durable_runtime};
pub mod voyage;
pub use voyage::*;
pub mod forms;
mod shell;
pub use shell::*;
pub mod mcp;
pub use mcp::*;
pub mod agents;
pub mod inventory;
pub use inventory::*;
pub mod install;
pub use install::*;
pub mod update;
pub use update::*;
pub mod account;
pub use account::*;
pub mod orientation;
pub use orientation::*;
pub use runtimes::bottega::{BottegaChildProcess, BottegaRuntimeOptions, create_bottega_runtime};
pub use runtimes::pi::{PiRuntimeOptions, create_pi_runtime};
pub use runtimes::stream::{SideQuestionOptions, SideQuestionResult};
