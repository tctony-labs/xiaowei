use std::sync::{Arc, OnceLock};

use xw_agent::{AgentError, AgentService, InputSource, SourceKind};
use xw_gateway::{CallContext, ErrorCode, GatewayError, uds};

use crate::{gateway_binding::xiaowei_agent_agent_service as api, host::Host};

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

pub fn services() -> uds::Services {
    let service = Arc::new(OnceLock::new());
    let create = api::CREATE_SESSION.handler(move |request, client| {
        let service = service.clone();
        async move {
            if request.cwd.is_some() {
                return Err(GatewayError::new(
                    ErrorCode::InvalidArgument,
                    "unexpected cwd",
                ));
            }
            let agent = service.get_or_init(|| AgentService::new(Arc::new(Host::new(&client))));
            agent
                .create_session_with_source(request, source())
                .await
                .map_err(failure)
        }
    });
    let handlers = vec![create];
    let routes = handlers.iter().map(|r| r.route.name.clone()).collect();
    uds::Services {
        handlers,
        required: vec![(xw_agent_llm::GET_MODEL_INFO.route(), None)],
        peer: CallContext::restricted("go-server", routes, vec![]),
    }
}
