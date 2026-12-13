use std::collections::HashMap;

use proto_gateway_rs::xiaowei::gateway::v1 as pb;
use serde::Deserialize;

use crate::protocol::{Manifest, WireResult};
use crate::stream::StreamPolicy;
use crate::{ErrorCode, GatewayError, MethodKind, Route};

pub(crate) fn invalid(reason: &str) -> GatewayError {
    GatewayError::new(ErrorCode::Incompatible, reason)
}

pub(crate) fn route(value: Option<pb::Route>, kind: MethodKind) -> Result<Route, GatewayError> {
    let value = value.ok_or_else(|| invalid("missing Gateway route"))?;
    let route = Route {
        name: value.name,
        kind,
        control_version: value.control_version,
        contract_version: value.contract_version,
        input: value.input,
        output: value.output,
    };
    route.validate()?;
    Ok(route)
}

pub(crate) fn encode_route(route: Route) -> pb::Route {
    pb::Route {
        name: route.name,
        control_version: route.control_version,
        contract_version: route.contract_version,
        input: route.input,
        output: route.output,
    }
}

pub(crate) fn kind(kind: MethodKind) -> pb::MethodKind {
    match kind {
        MethodKind::Unary => pb::MethodKind::Unary,
        MethodKind::ServerStreaming => pb::MethodKind::ServerStreaming,
    }
}

pub(crate) fn policy(value: &pb::StreamPolicy) -> Result<StreamPolicy, GatewayError> {
    let policy = StreamPolicy {
        max_chunk_bytes: value.max_chunk_bytes as usize,
        queue_items: value.queue_items as usize,
        queue_bytes: value.queue_bytes as usize,
        max_owner_streams: value.max_owner_streams as usize,
        max_caller_streams: value.max_caller_streams as usize,
        open_timeout_ms: value.open_timeout_ms.into(),
        producer_idle_ms: value.producer_idle_ms.into(),
        consumer_idle_ms: value.consumer_idle_ms.into(),
        total_ms: value.total_ms.into(),
    };
    policy.validate()?;
    if policy.max_chunk_bytes > 8 << 20 {
        return Err(invalid("chunk limit exceeds transport limit"));
    }
    Ok(policy)
}

fn encode_policy(policy: StreamPolicy) -> pb::StreamPolicy {
    pb::StreamPolicy {
        max_chunk_bytes: policy.max_chunk_bytes as u32,
        queue_items: policy.queue_items as u32,
        queue_bytes: policy.queue_bytes as u32,
        max_owner_streams: policy.max_owner_streams as u32,
        max_caller_streams: policy.max_caller_streams as u32,
        open_timeout_ms: policy.open_timeout_ms as u32,
        producer_idle_ms: policy.producer_idle_ms as u32,
        consumer_idle_ms: policy.consumer_idle_ms as u32,
        total_ms: policy.total_ms as u32,
    }
}

pub(crate) fn manifest(local: Manifest, streams: bool) -> Result<pb::Manifest, GatewayError> {
    if !local.events.is_empty() {
        return Err(invalid("unsupported event registration"));
    }
    let mut routes = Vec::new();
    for entry in local.routes {
        if !streams && entry.route.kind != MethodKind::Unary {
            return Err(invalid("expected unary manifest"));
        }
        let kind = kind(entry.route.kind) as i32;
        let stream_policy = entry.stream_policy.map(encode_policy);
        if let Some(value) = &stream_policy {
            policy(value)?;
            if entry.options_schema.is_some() {
                return Err(invalid("stream options not supported"));
            }
        }
        routes.push(pb::RouteRegistration {
            route: Some(encode_route(entry.route)),
            kind,
            options_schema: entry.options_schema,
            timeout_ms: entry
                .timeout_ms
                .try_into()
                .map_err(|_| invalid("invalid timeout"))?,
            max_concurrency: entry.max_concurrency as u64,
            stream_policy,
        });
    }
    Ok(pb::Manifest {
        routes,
        events: vec![],
    })
}

pub(crate) struct Import {
    pub route: Route,
    pub timeout_ms: u32,
    pub policy: Option<pb::StreamPolicy>,
}

pub(crate) fn imports(
    hello: pb::Manifest,
    streams: bool,
) -> Result<HashMap<String, Import>, GatewayError> {
    let mut routes = HashMap::new();
    if !hello.events.is_empty() {
        return Err(invalid("unsupported event registration"));
    }
    for entry in hello.routes {
        let kind = match (entry.kind(), &entry.stream_policy) {
            (pb::MethodKind::Unary, None) => MethodKind::Unary,
            (pb::MethodKind::ServerStreaming, Some(value))
                if streams && entry.options_schema.is_none() =>
            {
                policy(value)?;
                MethodKind::ServerStreaming
            }
            _ => return Err(invalid("invalid method policy")),
        };
        if entry.timeout_ms == 0 || entry.max_concurrency == 0 {
            return Err(invalid("invalid Gateway route registration"));
        }
        if let Some(schema) = entry.options_schema.as_deref() {
            crate::protocol::validate_name(schema)?;
        }
        let route = route(entry.route, kind)?;
        let name = route.name.clone();
        let registration = Import {
            route,
            timeout_ms: entry.timeout_ms,
            policy: entry.stream_policy,
        };
        if routes.insert(name, registration).is_some() {
            return Err(invalid("duplicate Gateway route"));
        }
    }
    Ok(routes)
}

pub(crate) fn outcome(result: WireResult) -> pb::result::Outcome {
    match result {
        Ok(bytes) => pb::result::Outcome::Data(bytes),
        Err(error) => pb::result::Outcome::Error(pb::Failure {
            code: match error.code {
                ErrorCode::Cancelled => "CANCELLED",
                ErrorCode::ResourceExhausted => "RESOURCE_EXHAUSTED",
                ErrorCode::UnknownRoute => "UNKNOWN_ROUTE",
                ErrorCode::NotFound => "NOT_FOUND",
                ErrorCode::OwnerUnavailable => "OWNER_UNAVAILABLE",
                ErrorCode::InvalidArgument => "INVALID_ARGUMENT",
                ErrorCode::ConcurrencyFull => "CONCURRENCY_FULL",
                ErrorCode::Timeout => "TIMEOUT",
                ErrorCode::Unauthorized => "UNAUTHORIZED",
                ErrorCode::HandlerError => "HANDLER_ERROR",
                ErrorCode::Conflict => "CONFLICT",
                ErrorCode::Incompatible => "INCOMPATIBLE",
                ErrorCode::WrongMethodKind => "WRONG_METHOD_KIND",
            }
            .into(),
            message: error.message,
        }),
    }
}

pub(super) fn decode_error(error: pb::Failure) -> GatewayError {
    let code = serde::de::value::StrDeserializer::<serde::de::value::Error>::new(&error.code);
    GatewayError::new(
        ErrorCode::deserialize(code).unwrap_or(ErrorCode::HandlerError),
        error.message,
    )
}

pub(crate) fn decode_result(result: pb::Result) -> WireResult {
    match result.outcome {
        Some(pb::result::Outcome::Data(bytes)) => Ok(bytes),
        Some(pb::result::Outcome::Error(error)) => Err(decode_error(error)),
        _ => Err(invalid("expected data result")),
    }
}
