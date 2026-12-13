use std::sync::Arc;

use futures_util::stream::try_unfold;
use proto_gateway_rs::xiaowei::gateway::v1::{self as pb, frame::Body, result::Outcome};
use tokio::sync::mpsc;

use super::{Endpoint, check_size, closed, wire};
use crate::stream::{RemoteOpen, ResponseStream, error};
use crate::{CancelHandle, ErrorCode, GatewayError, MethodKind, Route};

pub(super) struct Producer {
    pub cancel: CancelHandle,
    pulls: mpsc::Sender<String>,
    busy: bool,
}

fn failure(err: GatewayError) -> Outcome {
    wire::outcome(Err(err))
}

impl Endpoint {
    pub(super) fn install_streams(self: &Arc<Self>) -> Result<(), GatewayError> {
        let mut policies = std::collections::HashMap::new();
        for (name, entry) in &self.imports {
            if let Some(policy) = &entry.policy {
                policies.insert(name.clone(), wire::policy(policy)?);
            }
        }
        let weak = Arc::downgrade(self);
        self.registry.set_remote_stream_for_owner(
            Arc::new(move |route, payload, context| {
                let endpoint = weak.upgrade();
                Box::pin(async move {
                    endpoint
                        .ok_or_else(closed)?
                        .open_remote(route, payload, context)
                        .await
                })
            }),
            self.owner.clone(),
            policies,
        );
        Ok(())
    }

    pub(super) fn open_local(
        self: &Arc<Self>,
        id: String,
        call: pb::Call,
    ) -> Result<(), GatewayError> {
        if call.service_options.is_some() {
            return self.reply(
                id,
                failure(error(ErrorCode::InvalidArgument, "stream options")),
            );
        }
        if let Err(err) = check_size(&call.payload, None) {
            return self.reply(id, failure(err));
        }
        let route = match wire::route(call.route, MethodKind::ServerStreaming) {
            Ok(route) => route,
            Err(err) => return self.reply(id, failure(err)),
        };
        let context = match self.peer.inbound(&route.name, call.context_ref) {
            Ok(context) => context,
            Err(err) => return self.reply(id, failure(err)),
        };
        let Some(policy) = self.policies.get(&route.name).cloned() else {
            return self.reply(
                id,
                failure(error(ErrorCode::UnknownRoute, "stream not registered")),
            );
        };
        let cancel = CancelHandle::new();
        let (pulls, receiver) = mpsc::channel(1);
        {
            let mut streams = self.streams.lock().unwrap();
            streams.insert(
                id.clone(),
                Producer {
                    cancel: cancel.clone(),
                    pulls,
                    busy: true,
                },
            );
        }
        let endpoint = self.clone();
        self.runtime.spawn(async move {
            let opening =
                endpoint
                    .registry
                    .open_stream(&route, call.payload, context, Some(&endpoint.owner));
            let opened = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(crate::rpc::cancelled()),
                result = opening => result,
            };
            let stream = match opened {
                Ok(stream) => stream,
                Err(err) => {
                    endpoint.streams.lock().unwrap().remove(&id);
                    let _ = endpoint.reply(id, failure(err));
                    return;
                }
            };
            endpoint.mark_idle(&id);
            if endpoint.reply(id.clone(), Outcome::Opened(policy)).is_err() {
                return;
            }
            endpoint.produce(id, stream, cancel, receiver).await;
        });
        Ok(())
    }

    fn mark_idle(&self, id: &str) {
        if let Some(stream) = self.streams.lock().unwrap().get_mut(id) {
            stream.busy = false;
        }
    }

    async fn produce(
        &self,
        id: String,
        stream: ResponseStream,
        cancel: CancelHandle,
        mut pulls: mpsc::Receiver<String>,
    ) {
        let handle = stream.cancel_handle();
        let mut terminal = handle.life.terminal.subscribe();
        loop {
            let request = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                _ = terminal.wait_for(Option::is_some) => break,
                request = pulls.recv() => match request {
                    Some(id) => id,
                    None => break,
                },
            };
            let item = tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(crate::rpc::cancelled()),
                item = handle.next() => item,
            };
            let outcome = match item {
                Ok(Some(bytes)) => Outcome::Data(bytes),
                Ok(None) => Outcome::Done(()),
                Err(err) => failure(err),
            };
            if !matches!(outcome, Outcome::Data(_)) {
                self.streams.lock().unwrap().remove(&id);
                let _ = self.reply(request, outcome);
                return;
            }
            self.mark_idle(&id);
            if self.reply(request, outcome).is_err() {
                break;
            }
        }
        self.streams.lock().unwrap().remove(&id);
        // A pull can arrive while the source is finishing its idle timeout.
        if let Ok(request) = pulls.try_recv() {
            let err = terminal
                .borrow()
                .clone()
                .and_then(Result::err)
                .unwrap_or_else(crate::rpc::cancelled);
            let _ = self.reply(request, failure(err));
        }
    }

    pub(super) fn pull(&self, id: String, target: String) -> Result<(), GatewayError> {
        let mut streams = self.streams.lock().unwrap();
        let err = match streams.get_mut(&target) {
            None => error(ErrorCode::NotFound, "stream not found"),
            Some(stream) if stream.busy => error(ErrorCode::Conflict, "next already pending"),
            Some(stream) => {
                stream.busy = true;
                stream.pulls.try_send(id).map_err(|_| closed())?;
                return Ok(());
            }
        };
        drop(streams);
        self.reply(id, failure(err))
    }

    pub(super) fn cancel_stream(&self, target: &str) {
        if let Some(stream) = self.streams.lock().unwrap().remove(target) {
            stream.cancel.cancel();
        }
    }

    async fn open_remote(
        self: Arc<Self>,
        route: Route,
        payload: Vec<u8>,
        context: crate::CallContext,
    ) -> Result<RemoteOpen, GatewayError> {
        let entry = self
            .imports
            .get(&route.name)
            .ok_or_else(|| error(ErrorCode::UnknownRoute, "stream not registered"))?;
        if entry.route != route {
            return Err(wire::invalid("stream contract mismatch"));
        }
        check_size(&payload, None)?;
        crate::CallContext::check_reference(context.reference())?;
        let policy = entry
            .policy
            .as_ref()
            .ok_or_else(|| wire::invalid("missing policy"))?;
        let call = Body::StreamOpen(pb::Call {
            route: Some(wire::encode_route(route)),
            payload,
            context_ref: context.reference().to_vec(),
            ..Default::default()
        });
        let mut remote = Remote {
            endpoint: self.clone(),
            id: self.next_id(),
            idle_ms: policy.producer_idle_ms,
            active: true,
        };
        let result = self
            .request(&remote.id, call, policy.open_timeout_ms)
            .await?;
        match result.outcome {
            Some(Outcome::Opened(actual)) if &actual == policy => {}
            Some(Outcome::Error(err)) => {
                remote.active = false;
                return Err(wire::decode_error(err));
            }
            _ => return Err(wire::invalid("unexpected stream policy")),
        }
        let source = try_unfold(remote, |mut remote| async move {
            let endpoint = &remote.endpoint;
            let next = Body::StreamNext(remote.id.clone());
            let result = endpoint
                .request(&endpoint.next_id(), next, remote.idle_ms)
                .await?;
            match result.outcome {
                Some(Outcome::Done(())) => {
                    remote.active = false;
                    drop(remote);
                    Ok(None)
                }
                _ => {
                    let bytes = wire::decode_result(result)?;
                    check_size(&bytes, None)?;
                    Ok(Some((bytes, remote)))
                }
            }
        });
        Ok(RemoteOpen {
            source: Box::pin(source),
            policy: wire::policy(policy)?,
        })
    }
}

// Dropping an opening future or an unconsumed stream cancels the same open ID.
struct Remote {
    endpoint: Arc<Endpoint>,
    id: String,
    idle_ms: u32,
    active: bool,
}

impl Drop for Remote {
    fn drop(&mut self) {
        if self.active {
            let body = Body::StreamCancel(self.id.clone());
            let _ = self.endpoint.emit(self.endpoint.next_id(), body);
        }
    }
}
