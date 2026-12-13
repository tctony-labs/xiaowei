mod gateway;
#[allow(dead_code)]
mod gateway_binding;
mod host;

use std::path::PathBuf;
use std::time::{Duration, Instant};
use xw_gateway::{ErrorCode, uds};

const INITIAL_DELAY: Duration = Duration::from_millis(100);
const MAX_DELAY: Duration = Duration::from_secs(5);
const WARNING_INTERVAL: Duration = Duration::from_secs(30);

#[tokio::main]
async fn main() {
    let path = std::env::var_os("XIAOWEI_AGENT_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/run/xiaowei/gateway.sock"));
    let mut delay = INITIAL_DELAY;
    let mut next_warning = Instant::now();

    loop {
        let connect = uds::connect(&path, gateway::services());
        match tokio::time::timeout(Duration::from_secs(5), connect).await {
            Ok(Ok(connection)) => {
                eprintln!("INFO Agent connected to Go server");
                connection.closed().await;
                delay = INITIAL_DELAY;
                next_warning = Instant::now() + MAX_DELAY;
                eprintln!("INFO Agent disconnected from Go server, reconnecting in {delay:?}");
            }
            Ok(Err(error)) if error.code == ErrorCode::OwnerUnavailable => {
                // A Go restart briefly removes the socket. Report only sustained outages.
                if Instant::now() >= next_warning {
                    eprintln!(
                        "WARN Agent waiting for Go server socket, retrying in {delay:?} ({})",
                        error.message
                    );
                    next_warning = Instant::now() + WARNING_INTERVAL;
                }
            }
            Ok(Err(error)) => {
                eprintln!("ERROR Agent connection failed, retrying in {delay:?} ({error})");
            }
            Err(_) => {
                eprintln!("ERROR Agent handshake timed out, retrying in {delay:?}");
            }
        }

        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(MAX_DELAY);
    }
}
