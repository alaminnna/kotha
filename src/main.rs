mod auth;
mod config;
mod hub;
mod limits;
mod proto;
mod worker;

use config::{Config, Mode};
use mimalloc::MiMalloc;

/// mimalloc cuts heap fragmentation and RAM per WebSocket connection
/// on constrained 0.1 vCPU / 512 MB RAM containers.
#[global_allocator]
static GLOBAL: MiMalloc = MiMalloc;

/// Single-threaded Tokio runtime eliminates multi-thread scheduler overhead
/// and extra thread-stack RAM on 0.1 vCPU containers.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    let _ = dotenvy::dotenv();

    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("config error: {err}");
            std::process::exit(1);
        }
    };

    let result = match cfg.mode {
        Mode::Hub => hub::run_hub(cfg).await,
        Mode::Worker => worker::run_worker(cfg).await,
    };

    if let Err(err) = result {
        eprintln!("fatal: {err}");
        std::process::exit(1);
    }
}
