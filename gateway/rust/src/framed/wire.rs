use std::collections::HashMap;

use proto_gateway_rs::xiaowei::gateway::v1 as pb;
use serde::Deserialize;

use crate::protocol::{Manifest, WireResult};
use crate::{ErrorCode, GatewayError, MethodKind, Route};

pub(crate) fn invalid(reason: &str) -> GatewayError {
    GatewayError::new(ErrorCode::Incompatible, reason)
}

pub(crate) fn route(value: Option<pb::Route>) -> Result<Route, GatewayError> {
    let value = value.ok_or_else(|| invalid("missing Gateway route"))?;
    let route = Route {
        name: value.name,
        kind: MethodKind::Unary,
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

pub(crate) fn manifest(local: Manifest) -> Result<pb::Manifest, GatewayError> {
    if !local.events.is_empty() {
        return Err(invalid("expected unary manifest"));
    }
    let mut routes = Vec::new();
    for entry in local.routes {
        if entry.route.kind != MethodKind::Unary {
            return Err(invalid("expected unary manifest"));
        }
        routes.push(pb::RouteRegistration {
            route: Some(encode_route(entry.route)),
            kind: pb::MethodKind::Unary as i32,
            options_schema: entry.options_schema,
            timeout_ms: entry
                .timeout_ms
                .try_into()
                .map_err(|_| invalid("invalid timeout"))?,
            max_concurrency: entry.max_concurrency as u64,
            stream_policy: None,
        });
    }
    Ok(pb::Manifest {
        routes,
        events: vec![],
    })
}

pub(crate) fn imports(hello: pb::Manifest) -> Result<HashMap<String, (Route, u32)>, GatewayError> {
    let mut routes = HashMap::new();
    if !hello.events.is_empty() {
        return Err(invalid("expected unary manifest"));
    }
    for entry in hello.routes {
        if entry.kind() != pb::MethodKind::Unary
            || entry.stream_policy.is_some()
            || entry.timeout_ms == 0
            || entry.max_concurrency == 0
        {
            return Err(invalid("invalid Gateway route registration"));
        }
        if let Some(schema) = entry.options_schema.as_deref() {
            crate::protocol::validate_name(schema)?;
        }
        let route = route(entry.route)?;
        if routes
            .insert(route.name.clone(), (route, entry.timeout_ms))
            .is_some()
        {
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

pub(crate) fn decode_result(result: pb::Result) -> WireResult {
    match result.outcome {
        Some(pb::result::Outcome::Data(bytes)) => Ok(bytes),
        Some(pb::result::Outcome::Error(error)) => {
            let code =
                serde::de::value::StrDeserializer::<serde::de::value::Error>::new(&error.code);
            Err(GatewayError::new(
                ErrorCode::deserialize(code).unwrap_or(ErrorCode::HandlerError),
                error.message,
            ))
        }
        _ => Err(invalid("expected unary result")),
    }
}
