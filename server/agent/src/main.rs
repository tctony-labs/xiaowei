mod gateway;
#[allow(dead_code)]
mod gateway_binding;
mod host;

use std::path::PathBuf;
use std::time::Duration;
use xw_gateway::uds;

#[tokio::main]
async fn main() {
    let path = std::env::var_os("XIAOWEI_AGENT_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/run/xiaowei/gateway.sock"));
    let mut delay = Duration::from_millis(100);
    loop {
        let connect = uds::connect(&path, gateway::services());
        match tokio::time::timeout(Duration::from_secs(5), connect).await {
            Ok(Ok(connection)) => {
                eprintln!("Agent connected to Go server");
                delay = Duration::from_millis(100);
                connection.closed().await;
                eprintln!("Agent connection closed");
            }
            Ok(Err(error)) => eprintln!("Agent connection failed: {:?}", error.code),
            Err(_) => eprintln!("Agent handshake timed out"),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(5));
    }
}
