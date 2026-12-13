use std::{sync::Arc, time::Duration};

use xw_agent_tools_mcp::{Manager, ServerConfig, Status};
use xw_gateway::{CallContext, Client, ErrorCode, GatewayError};

use crate::gateway_binding::xiaowei_agenthost_mcp_service::GET_SERVERS;

// One manager per UDS connection. Credentials never enter the session or LLM request.
pub async fn load(client: &Client) -> Result<Option<Arc<Manager>>, GatewayError> {
    let scope = CallContext::restricted("server-agent", vec![GET_SERVERS.name.into()], vec![]);
    let config = client.registry().client(scope);
    let response = GET_SERVERS.call(&config, ()).await?;
    if response.servers.is_empty() {
        return Ok(None);
    }
    let mut servers = Vec::new();
    let mut ids = Vec::new();
    for server in response.servers {
        ids.push(server.id.clone());
        servers.push(ServerConfig {
            id: server.id,
            url: server.url,
            bearer_token: server.bearer_token,
            timeout: Duration::from_millis(server.timeout_ms),
        });
    }
    let manager = Arc::new(Manager::default());
    manager
        .apply(servers)
        .map_err(|_| GatewayError::new(ErrorCode::InvalidArgument, "invalid MCP configuration"))?;

    // Bound cold-start discovery. Slow servers keep connecting in the background.
    let _ = tokio::time::timeout(Duration::from_secs(1), manager.wait_for_initial()).await;
    for id in ids {
        let status = manager.status(&id).expect("configured MCP server");
        let level = if status == Status::Ready {
            "INFO"
        } else {
            "WARN"
        };
        eprintln!("{level} MCP server={id} status={status:?}");
    }
    Ok(Some(manager))
}
