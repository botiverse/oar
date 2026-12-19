#![forbid(unsafe_code)]
mod cli;
use std::process::ExitCode;
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> ExitCode {
    match Box::pin(cli::execute()).await {
        Ok(code) => ExitCode::from(code),
        Err(oar::Error::Cancelled) => ExitCode::from(130),
        Err(oar::Error::Io(e)) if e.kind() == std::io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
