//! Dispatch complete Gateway frames independently of the underlying byte transport.
mod streams;
pub(crate) mod wire;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use prost::Message;
use proto_gateway_rs::xiaowei::gateway::v1::{self as pb, Frame, frame::Body, result::Outcome};
use tokio::sync::{mpsc, oneshot};

use crate::invoke::Owner;
use crate::protocol::WireResult;
use crate::{
    CallContext, CancelHandle, ErrorCode, GatewayError, InvokeRegistration, Route, XwInvokeRegistry,
};
use wire::invalid;

const VERSION: u32 = 1;
const LIMIT: usize = 256;

fn check_size(data: &[u8], options: Option<&[u8]>) -> Result<(), GatewayError> {
    if data.len() > 8 << 20 || options.is_some_and(|v| v.len() > 64 << 10) {
        return Err(GatewayError::new(
            ErrorCode::ResourceExhausted,
            "message too large",
        ));
    }
    Ok(())
}

fn closed() -> GatewayError {
    GatewayError::new(ErrorCode::OwnerUnavailable, "Gateway endpoint closed")
}

pub(crate) struct Local {
    registry: Arc<XwInvokeRegistry>,
    owner: Owner,
    pub manifest: pb::Manifest,
}

impl Local {
    pub fn new(handlers: Vec<InvokeRegistration>, streams: bool) -> Result<Self, GatewayError> {
        for handler in &handlers {
            if handler.route.kind == crate::MethodKind::ServerStreaming
                && handler.stream_handler.is_none()
            {
                return Err(invalid("missing stream handler"));
            }
        }
        let registry = XwInvokeRegistry::new();
        let owner = registry.register_owner("rust", handlers, vec![])?;
        let manifest = wire::manifest(registry.manifest(&owner)?, streams)?;
        Ok(Self {
            registry,
            owner,
            manifest,
        })
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Role {
    prefix: &'static str,
    streams: bool,
}

impl Role {
    #[cfg(feature = "nsh")]
    const NSH: Self = Self {
        prefix: "r:",
        streams: false,
    };

    #[cfg(all(unix, feature = "uds"))]
    pub fn uds(listener: bool) -> Self {
        Self {
            prefix: if listener { "l:" } else { "d:" },
            streams: true,
        }
    }
}

pub struct Endpoint {
    role: Role,
    peer: CallContext,
    generation: String,
    registry: Arc<XwInvokeRegistry>,
    owner: Owner,
    runtime: tokio::runtime::Handle,
    imports: HashMap<String, wire::Import>,
    policies: HashMap<String, pb::StreamPolicy>,
    streams: Mutex<HashMap<String, streams::Producer>>,
    pulls: Mutex<HashSet<String>>,
    sequence: AtomicU64,
    outgoing: mpsc::Sender<Vec<u8>>,
    receiver: tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<pb::Result>>>,
    inbound: Mutex<HashMap<String, CancelHandle>>,
    closed: CancelHandle,
}

impl Endpoint {
    /// Open on the application's Tokio runtime. The first receive returns the Rust manifest.
    #[cfg(feature = "nsh")]
    pub fn open(
        hello: &[u8],
        handlers: Vec<InvokeRegistration>,
    ) -> Result<Arc<Self>, GatewayError> {
        let frame = Frame::decode(hello).map_err(|_| invalid("invalid Gateway hello"))?;
        if frame.version != VERSION || frame.generation.is_empty() || !frame.id.is_empty() {
            return Err(invalid("invalid Gateway hello"));
        }
        let Some(Body::Hello(hello)) = frame.body else {
            return Err(invalid("expected Gateway hello"));
        };
        let local = Local::new(handlers, false)?;
        let ready = local.manifest.clone();
        let endpoint = Self::attach(
            local,
            frame.generation,
            hello,
            Role::NSH,
            CallContext::trusted("tsx"),
        )?;
        endpoint.emit(String::new(), Body::Ready(ready))?;
        Ok(endpoint)
    }

    pub(crate) fn attach(
        local: Local,
        generation: String,
        remote: pb::Manifest,
        role: Role,
        peer: CallContext,
    ) -> Result<Arc<Self>, GatewayError> {
        let imports = wire::imports(remote, role.streams)?;
        for entry in &local.manifest.routes {
            if entry
                .route
                .as_ref()
                .is_some_and(|r| imports.contains_key(&r.name))
            {
                return Err(GatewayError::new(
                    ErrorCode::Conflict,
                    "duplicate service route",
                ));
            }
        }
        let policies = local
            .manifest
            .routes
            .iter()
            .filter_map(|entry| {
                Some((
                    entry.route.as_ref()?.name.clone(),
                    entry.stream_policy.clone()?,
                ))
            })
            .collect();
        let Local {
            registry, owner, ..
        } = local;
        let (outgoing, receiver) = mpsc::channel(LIMIT);
        let endpoint = Arc::new(Self {
            generation,
            role,
            peer,
            registry,
            owner,
            runtime: tokio::runtime::Handle::current(),
            imports,
            policies,
            streams: Mutex::default(),
            pulls: Mutex::default(),
            sequence: AtomicU64::new(1),
            outgoing,
            receiver: tokio::sync::Mutex::new(receiver),
            pending: Mutex::default(),
            inbound: Mutex::default(),
            closed: CancelHandle::new(),
        });
        let weak = Arc::downgrade(&endpoint);
        endpoint.registry.set_remote_invoker_cancellable(
            move |route, payload, context, cancel, options| {
                let endpoint = weak.upgrade();
                async move {
                    let endpoint = endpoint.ok_or_else(closed)?;
                    endpoint
                        .invoke_peer(route, payload, options, cancel, context)
                        .await
                }
            },
        );
        if role.streams {
            endpoint.install_streams()?;
        }
        Ok(endpoint)
    }

    pub fn client(&self) -> crate::Client {
        self.registry.client(CallContext::trusted("rust"))
    }

    pub async fn receive(&self) -> Option<Vec<u8>> {
        let mut receiver = self.receiver.lock().await;
        tokio::select! {
            biased;
            _ = self.closed.cancelled() => None,
            bytes = receiver.recv() => bytes,
        }
    }

    fn emit(&self, id: String, body: Body) -> Result<(), GatewayError> {
        if self.closed.is_cancelled() {
            return Err(closed());
        }
        let frame = Frame {
            version: VERSION,
            generation: self.generation.clone(),
            id,
            body: Some(body),
        };
        self.outgoing.try_send(frame.encode_to_vec()).map_err(|_| {
            // Losing a reply would strand its caller. Fail the session instead.
            self.close();
            GatewayError::new(ErrorCode::ResourceExhausted, "Gateway frame queue full")
        })
    }

    fn reply(&self, id: String, outcome: Outcome) -> Result<(), GatewayError> {
        self.pulls.lock().unwrap().remove(&id);
        self.emit(
            id,
            Body::Result(pb::Result {
                outcome: Some(outcome),
            }),
        )
    }

    /// Dispatch without waiting for a handler or callback.
    pub fn send(self: &Arc<Self>, bytes: &[u8]) -> Result<(), GatewayError> {
        let result = self.accept(bytes);
        if result.is_err() {
            self.close();
        }
        result
    }

    fn accept(self: &Arc<Self>, bytes: &[u8]) -> Result<(), GatewayError> {
        if self.closed.is_cancelled() {
            return Err(closed());
        }
        let frame = Frame::decode(bytes).map_err(|_| invalid("invalid Gateway frame"))?;
        if frame.version != VERSION || frame.generation != self.generation || frame.id.is_empty() {
            return Err(invalid("invalid Gateway session or request ID"));
        }
        let id = frame.id;
        if !matches!(frame.body, Some(Body::Result(_)))
            && (self.inbound.lock().unwrap().contains_key(&id)
                || self.streams.lock().unwrap().contains_key(&id)
                || self.pulls.lock().unwrap().contains(&id))
        {
            return Err(invalid("duplicate request"));
        }
        match frame.body {
            Some(Body::Invoke(call)) => {
                if let Err(error) = check_size(&call.payload, call.service_options.as_deref()) {
                    return self.reply(id, wire::outcome(Err(error)));
                }
                let route = match wire::route(call.route, crate::MethodKind::Unary) {
                    Ok(route) => route,
                    Err(error) => return self.reply(id, wire::outcome(Err(error))),
                };
                let context = match self.peer.inbound(&route.name, call.context_ref) {
                    Ok(context) => context,
                    Err(err) => return self.reply(id, wire::outcome(Err(err))),
                };
                let cancel = CancelHandle::new();
                {
                    let mut inbound = self.inbound.lock().unwrap();
                    if inbound.len() >= LIMIT {
                        drop(inbound);
                        let error = GatewayError::new(ErrorCode::ConcurrencyFull, "Gateway busy");
                        return self.reply(id, wire::outcome(Err(error)));
                    }
                    inbound.insert(id.clone(), cancel.clone());
                }
                let endpoint = self.clone();
                self.runtime.spawn(async move {
                    let result = endpoint
                        .registry
                        .dispatch_local_cancellable(
                            &endpoint.owner,
                            &route,
                            call.payload,
                            context,
                            cancel,
                            call.service_options,
                        )
                        .await;
                    let result = result.and_then(|data| {
                        check_size(&data, None)?;
                        Ok(data)
                    });
                    endpoint.inbound.lock().unwrap().remove(&id);
                    let _ = endpoint.reply(id, wire::outcome(result));
                });
            }
            Some(Body::InvokeCancel(target)) => {
                if let Some(cancel) = self.inbound.lock().unwrap().get(&target) {
                    cancel.cancel();
                }
                self.reply(id, Outcome::Ack(()))?;
            }
            Some(Body::Result(result)) => {
                // Cancellation acknowledgements and late results have no waiting caller.
                if let Some(sender) = self.pending.lock().unwrap().remove(&id) {
                    let _ = sender.send(result);
                }
            }
            Some(Body::StreamOpen(call)) if self.role.streams => return self.open_local(id, call),
            Some(Body::StreamNext(target)) if self.role.streams => {
                self.pulls.lock().unwrap().insert(id.clone());
                return self.pull(id, target);
            }
            Some(Body::StreamCancel(target)) if self.role.streams => {
                self.cancel_stream(&target);
                self.reply(id, Outcome::Ack(()))?;
            }
            _ => return Err(invalid("unsupported Gateway operation")),
        }
        Ok(())
    }

    fn next_id(&self) -> String {
        format!(
            "{}{}",
            self.role.prefix,
            self.sequence.fetch_add(1, Ordering::Relaxed)
        )
    }

    async fn invoke_peer(
        &self,
        route: Route,
        payload: Vec<u8>,
        service_options: Option<Vec<u8>>,
        cancel: CancelHandle,
        context: CallContext,
    ) -> WireResult {
        let entry = self
            .imports
            .get(&route.name)
            .ok_or_else(|| GatewayError::new(ErrorCode::UnknownRoute, "route not registered"))?;
        entry.route.accepts(&route)?;
        check_size(&payload, service_options.as_deref())?;
        CallContext::check_reference(context.reference())?;
        let id = self.next_id();
        let body = Body::Invoke(pb::Call {
            route: Some(wire::encode_route(route)),
            payload,
            service_options,
            context_ref: context.reference().to_vec(),
        });
        let result = tokio::select! {
            result = self.request(&id, body, entry.timeout_ms) => result?,
            _ = cancel.cancelled() => return Err(crate::rpc::cancelled()),
        };
        let data = wire::decode_result(result)?;
        check_size(&data, None)?;
        Ok(data)
    }

    async fn request(
        &self,
        id: &str,
        body: Body,
        timeout: u32,
    ) -> Result<pb::Result, GatewayError> {
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= LIMIT {
                return Err(GatewayError::new(
                    ErrorCode::ConcurrencyFull,
                    "Gateway busy",
                ));
            }
            pending.insert(id.to_owned(), sender);
        }
        let _guard = Pending {
            endpoint: self,
            id,
            unary: matches!(body, Body::Invoke(_)),
        };
        self.emit(id.to_owned(), body)?;
        tokio::time::timeout(Duration::from_millis(u64::from(timeout) + 1000), receiver)
            .await
            .map_err(|_| GatewayError::new(ErrorCode::Timeout, "remote handler timed out"))?
            .map_err(|_| closed())
    }

    #[cfg(all(unix, feature = "uds"))]
    pub(crate) async fn closed(&self) {
        self.closed.cancelled().await;
    }

    pub fn close(&self) {
        self.closed.cancel();
        self.registry.unregister_owner(&self.owner);
        for (_, call) in self.inbound.lock().unwrap().drain() {
            call.cancel();
        }
        for (_, stream) in self.streams.lock().unwrap().drain() {
            stream.cancel.cancel();
        }
        self.pending.lock().unwrap().clear();
    }
}

// Rpc cancellation drops the invoke future, so notify the peer even without a final poll.
struct Pending<'a> {
    endpoint: &'a Endpoint,
    id: &'a str,
    unary: bool,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let pending = self.endpoint.pending.lock().unwrap().remove(self.id);
        if pending.is_some() && self.unary {
            let _ = self.endpoint.emit(
                self.endpoint.next_id(),
                Body::InvokeCancel(self.id.to_owned()),
            );
        }
    }
}
