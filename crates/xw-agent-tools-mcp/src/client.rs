use std::{sync::Arc, time::Duration};

use rmcp::{
    ClientHandler, Peer, RoleClient, ServiceError, ServiceExt,
    model::{CallToolRequestParams, CallToolResult, JsonObject, Tool},
    service::{NotificationContext, RunningService},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use tokio::{sync::Notify, time::timeout};
use xw_agent_runtime::{CancellationToken, tools::ToolError};

use crate::{ServerConfig, Status};

pub(crate) struct Changes(pub Arc<Notify>);

impl ClientHandler for Changes {
    async fn on_tool_list_changed(&self, _: NotificationContext<RoleClient>) {
        self.0.notify_one();
    }
}

pub(crate) type Connection = RunningService<RoleClient, Changes>;

pub(crate) async fn connect(config: &ServerConfig) -> Result<Connection, Status> {
    let mut options = StreamableHttpClientTransportConfig::with_uri(config.url.clone())
        .max_json_response_size(4 << 20)
        .max_sse_event_size(4 << 20)
        .control_request_timeout(config.timeout)
        .reinit_on_expired_session(false);
    if let Some(token) = &config.bearer_token {
        options = options.auth_header(token);
    }
    // Scope the TLS provider to this client, leaving the host process unchanged.
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = rustls::crypto::ring::default_provider();
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .map_err(|_| Status::Unavailable)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let http = reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(config.timeout)
        .build()
        .map_err(|_| Status::Unavailable)?;
    let transport = StreamableHttpClientTransport::with_client(http, options);
    let client = Changes(Arc::default());
    let service = timeout(config.timeout, client.serve(transport))
        .await
        .map_err(|_| Status::TimedOut)?
        .map_err(|error| {
            if error.is_authorization_required() {
                Status::Unauthorized
            } else {
                Status::Unavailable
            }
        })?;
    if !service
        .peer_info()
        .is_some_and(|info| info.capabilities.tools.is_some())
    {
        return Err(Status::Unavailable);
    }
    Ok(service)
}

#[derive(Clone)]
pub(crate) struct Client {
    pub peer: Peer<RoleClient>,
    pub timeout: Duration,
    pub reconnect: Arc<Notify>,
}

impl Client {
    pub async fn list(&self) -> Result<Vec<Tool>, Status> {
        timeout(self.timeout, self.peer.list_all_tools())
            .await
            .map_err(|_| Status::TimedOut)?
            .map_err(|error| {
                if error.is_authorization_required() {
                    Status::Unauthorized
                } else {
                    Status::Unavailable
                }
            })
    }

    pub async fn call(
        &self,
        name: String,
        args: JsonObject,
        cancel: CancellationToken,
    ) -> Result<CallToolResult, ToolError> {
        let params = CallToolRequestParams::new(name).with_arguments(args);
        // rmcp cancels the outstanding request on drop. Never replay side effects.
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(ToolError::Cancelled),
            result = timeout(self.timeout, self.peer.call_tool(params)) => result,
        };
        match result {
            Ok(Ok(result)) => Ok(result),
            Err(_) => Err(ToolError::Failed("MCP 调用超时，执行结果未知".into())),
            Ok(Err(ServiceError::McpError(_))) => Err(ToolError::Failed("MCP 请求失败".into())),
            Ok(Err(_)) => {
                self.reconnect.notify_one();
                Err(ToolError::Failed("MCP 连接异常，执行结果未知".into()))
            }
        }
    }
}
