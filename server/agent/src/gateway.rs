use std::{path::Path, sync::Arc};

use futures_util::stream;
use tokio::sync::OnceCell;
use xw_agent::protocol::agent_user_input::Content;
use xw_agent::{AgentError, AgentHost, AgentService, InputSource, SourceKind, ToolRegistration};
use xw_agent_tools_mcp::Manager;
use xw_agent_tools_web::WebFetch;
use xw_gateway::{CallContext, Client, ErrorCode, GatewayError, uds};

use crate::{
    gateway_binding::{
        xiaowei_agent_agent_service as api, xiaowei_agenthost_mcp_service::GET_SERVERS,
    },
    host::Host,
    mcp,
};

fn failure(error: AgentError) -> GatewayError {
    let code = match error {
        AgentError::InvalidArgument(_) | AgentError::InvalidAttachment(_) => {
            ErrorCode::InvalidArgument
        }
        AgentError::NotFound(_) => ErrorCode::NotFound,
        AgentError::Conflict(_) | AgentError::SessionUnavailable => ErrorCode::Conflict,
        AgentError::ResourceExhausted(_) => ErrorCode::ResourceExhausted,
        AgentError::ExecutionUnavailable | AgentError::Closed => ErrorCode::OwnerUnavailable,
        _ => ErrorCode::HandlerError,
    };
    GatewayError::new(code, "agent request failed")
}

fn source() -> InputSource {
    InputSource {
        kind: SourceKind::Remote,
        principal_id: "go-server".into(),
    }
}

fn current(service: &OnceCell<AgentService>) -> Result<&AgentService, GatewayError> {
    service
        .get()
        .ok_or_else(|| GatewayError::new(ErrorCode::NotFound, "session missing"))
}

// Model configuration stays fixed for this UDS connection.
async fn initialize(client: &Client) -> Result<AgentService, GatewayError> {
    let host = Arc::new(Host::new(client));
    let auxiliary = host
        .get_auxiliary_model_ref()
        .await
        .map_err(|_| GatewayError::new(ErrorCode::HandlerError, "auxiliary model lookup failed"))?;
    let service = AgentService::new(host);
    let mut tools = Vec::new();
    if auxiliary.is_some() {
        let fetch = WebFetch::new().map_err(|_| {
            GatewayError::new(ErrorCode::HandlerError, "WebFetch initialization failed")
        })?;
        tools.push(ToolRegistration::new("web.fetch", Arc::new(fetch)));
        eprintln!("INFO WebFetch enabled");
    }
    tools.push(ToolRegistration::current_time());
    service.set_tools(tools).map_err(failure)?;
    Ok(service)
}

pub async fn connect(path: &Path) -> Result<uds::Connection, GatewayError> {
    let catalog = Arc::new(OnceCell::new());
    let connection = uds::connect(path, services(catalog.clone())).await?;
    let client = connection.client();
    catalog.get_or_try_init(|| mcp::load(&client)).await?;
    Ok(connection)
}

fn services(catalog: Arc<OnceCell<Option<Arc<Manager>>>>) -> uds::Services {
    let service = Arc::new(OnceCell::new());
    let start = service.clone();
    let interrupt = service.clone();
    let subscribe = service.clone();
    let create = api::CREATE_SESSION.handler(move |request, client| {
        let service = service.clone();
        let catalog = catalog.clone();
        async move {
            if request.cwd.is_some() {
                return Err(GatewayError::new(
                    ErrorCode::InvalidArgument,
                    "unexpected cwd",
                ));
            }
            let agent = service.get_or_try_init(|| initialize(&client)).await?;
            // CreateSession may race with startup immediately after the UDS handshake.
            let mcp = catalog.get_or_try_init(|| mcp::load(&client)).await?;
            let response = agent
                .create_session_with_source(request, source())
                .await
                .map_err(failure)?;
            if let (Some(manager), Some(session)) = (mcp, &response.session) {
                let id = session
                    .session_id
                    .parse()
                    .map_err(|_| failure(AgentError::Internal))?;
                agent
                    .set_session_tool_source(id, Some(manager.clone()))
                    .map_err(failure)?;
            }
            Ok(response)
        }
    });
    let start = api::START_RUN.handler(move |request, client| {
        let service = start.clone();
        async move {
            if client.context().reference().len() != 32 {
                return Err(GatewayError::new(
                    ErrorCode::Unauthorized,
                    "missing run context",
                ));
            }
            if request.config.is_some()
                || request
                    .input
                    .iter()
                    .any(|i| !matches!(i.content, Some(Content::Text(_))))
            {
                return Err(GatewayError::new(
                    ErrorCode::InvalidArgument,
                    "expected text input",
                ));
            }
            current(&service)?
                .start_run_with_host(request, source(), Arc::new(Host::new(&client)))
                .await
                .map_err(failure)
        }
    });
    let interrupt = api::INTERRUPT_RUN.handler(move |request, _| {
        let service = interrupt.clone();
        async move { current(&service)?.interrupt_run(request).map_err(failure) }
    });
    let mut subscribe = api::SUBSCRIBE_SESSION.handler(move |request, _| {
        let service = subscribe.clone();
        async move {
            let subscription = current(&service)?
                .subscribe_session(request)
                .await
                .map_err(failure)?;
            Ok(stream::unfold(subscription, |mut subscription| async {
                let event = subscription.recv().await?;
                let event = event.map_err(|_| {
                    GatewayError::new(ErrorCode::ResourceExhausted, "subscriber lagged")
                });
                Some((event, subscription))
            }))
        }
    });
    // A session can remain idle between turns.
    subscribe.stream_policy.producer_idle_ms = 2_147_483_647;
    subscribe.stream_policy.queue_bytes = 1024 * 1024;
    let handlers = vec![create, start, interrupt, subscribe];
    let routes = handlers.iter().map(|r| r.route.name.clone()).collect();
    uds::Services {
        handlers,
        required: vec![
            (GET_SERVERS.route(), None),
            (xw_agent_llm::GET_MODEL_INFO.route(), None),
            (xw_agent_llm::GENERATE.route(), None),
        ],
        peer: CallContext::restricted("go-server", routes, vec![])
            .accept_reference(api::START_RUN.name),
    }
}
