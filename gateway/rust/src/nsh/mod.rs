//! One trusted in-process JS surface. Each NSH call carries one unprefixed Gateway v1 frame.
//! Only byte buffers cross threads. JS keeps one receive pending and dispatches independently.
mod wire;

use std::collections::HashMap;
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

fn closed() -> GatewayError {
    GatewayError::new(ErrorCode::OwnerUnavailable, "NSH endpoint closed")
}

pub struct Endpoint {
    generation: String,
    registry: Arc<XwInvokeRegistry>,
    owner: Owner,
    runtime: tokio::runtime::Handle,
    imports: HashMap<String, (Route, u32)>,
    sequence: AtomicU64,
    outgoing: mpsc::Sender<Vec<u8>>,
    receiver: tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<WireResult>>>,
    inbound: Mutex<HashMap<String, CancelHandle>>,
    closed: CancelHandle,
}

impl Endpoint {
    /// Open on the application's Tokio runtime. The first receive returns the Rust manifest.
    pub fn open(
        hello: &[u8],
        handlers: Vec<InvokeRegistration>,
    ) -> Result<Arc<Self>, GatewayError> {
        let frame = Frame::decode(hello).map_err(|_| invalid("invalid NSH hello"))?;
        if frame.version != VERSION || frame.generation.is_empty() || !frame.id.is_empty() {
            return Err(invalid("invalid NSH hello"));
        }
        let Some(Body::Hello(hello)) = frame.body else {
            return Err(invalid("expected NSH hello"));
        };
        let imports = wire::imports(hello)?;
        if handlers.iter().any(|h| imports.contains_key(&h.route.name)) {
            return Err(GatewayError::new(
                ErrorCode::Conflict,
                "duplicate service route",
            ));
        }
        let registry = XwInvokeRegistry::new();
        let owner = registry.register_owner("rust", handlers, vec![])?;
        let ready = wire::manifest(registry.manifest(&owner)?)?;
        let (outgoing, receiver) = mpsc::channel(LIMIT);
        let endpoint = Arc::new(Self {
            generation: frame.generation,
            registry,
            owner,
            runtime: tokio::runtime::Handle::current(),
            imports,
            sequence: AtomicU64::new(1),
            outgoing,
            receiver: tokio::sync::Mutex::new(receiver),
            pending: Mutex::default(),
            inbound: Mutex::default(),
            closed: CancelHandle::new(),
        });
        let weak = Arc::downgrade(&endpoint);
        endpoint.registry.set_remote_invoker_cancellable(
            move |route, payload, _, cancel, options| {
                let endpoint = weak.upgrade();
                async move {
                    let endpoint = endpoint.ok_or_else(closed)?;
                    endpoint.invoke_js(route, payload, options, cancel).await
                }
            },
        );
        endpoint.emit(String::new(), Body::Ready(ready))?;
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
            GatewayError::new(ErrorCode::ResourceExhausted, "NSH frame queue full")
        })
    }

    fn reply(&self, id: String, outcome: Outcome) -> Result<(), GatewayError> {
        self.emit(
            id,
            Body::Result(pb::Result {
                outcome: Some(outcome),
            }),
        )
    }

    /// The engine thread only accepts frames. It never waits for a handler or callback.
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
        let frame = Frame::decode(bytes).map_err(|_| invalid("invalid NSH frame"))?;
        if frame.version != VERSION || frame.generation != self.generation || frame.id.is_empty() {
            return Err(invalid("invalid NSH session or request ID"));
        }
        let id = frame.id;
        match frame.body {
            Some(Body::Invoke(call)) => {
                let route = wire::route(call.route)?;
                let cancel = CancelHandle::new();
                {
                    let mut inbound = self.inbound.lock().unwrap();
                    if inbound.contains_key(&id) {
                        return Err(invalid("duplicate invocation"));
                    }
                    if inbound.len() >= LIMIT {
                        drop(inbound);
                        let error = GatewayError::new(ErrorCode::ConcurrencyFull, "NSH busy");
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
                            CallContext::trusted("tsx"),
                            cancel,
                            call.service_options,
                        )
                        .await;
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
                    let _ = sender.send(wire::decode_result(result));
                }
            }
            _ => return Err(invalid("unsupported NSH operation")),
        }
        Ok(())
    }

    fn next_id(&self) -> String {
        format!("r:{}", self.sequence.fetch_add(1, Ordering::Relaxed))
    }

    async fn invoke_js(
        &self,
        route: Route,
        payload: Vec<u8>,
        service_options: Option<Vec<u8>>,
        cancel: CancelHandle,
    ) -> WireResult {
        let (actual, timeout) = self
            .imports
            .get(&route.name)
            .ok_or_else(|| GatewayError::new(ErrorCode::UnknownRoute, "route not registered"))?;
        actual.accepts(&route)?;
        let id = self.next_id();
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= LIMIT {
                return Err(GatewayError::new(ErrorCode::ConcurrencyFull, "NSH busy"));
            }
            pending.insert(id.clone(), sender);
        }
        let _guard = Pending {
            endpoint: self,
            id: &id,
        };
        self.emit(
            id.clone(),
            Body::Invoke(pb::Call {
                route: Some(wire::encode_route(route)),
                payload,
                service_options,
                context_ref: vec![],
            }),
        )?;
        tokio::select! {
            result = receiver => result.unwrap_or_else(|_| Err(closed())),
            _ = cancel.cancelled() => Err(crate::rpc::cancelled()),
            _ = tokio::time::sleep(Duration::from_millis(u64::from(*timeout) + 1000)) => {
                Err(GatewayError::new(ErrorCode::Timeout, "JS handler timed out"))
            }
        }
    }

    pub fn close(&self) {
        self.closed.cancel();
        self.registry.unregister_owner(&self.owner);
        for (_, call) in self.inbound.lock().unwrap().drain() {
            call.cancel();
        }
        self.pending.lock().unwrap().clear();
    }
}

// Rpc cancellation drops the invoke future, so notify JS even without a final poll.
struct Pending<'a> {
    endpoint: &'a Endpoint,
    id: &'a str,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let pending = self.endpoint.pending.lock().unwrap().remove(self.id);
        if pending.is_some() {
            let _ = self.endpoint.emit(
                self.endpoint.next_id(),
                Body::InvokeCancel(self.id.to_owned()),
            );
        }
    }
}
