//! Each connection owns a registry and exchanges a fixed manifest before dispatch.
use std::path::Path;
use std::sync::Arc;

use prost::Message;
use proto_gateway_rs::xiaowei::gateway::v1::{Frame, frame::Body};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};

use crate::framed::{Endpoint, Local, Role, wire::invalid};
use crate::{CallContext, Client, ErrorCode, GatewayError, InvokeRegistration, Route};

const MAX_FRAME: usize = 9 << 20;

pub struct Services {
    pub handlers: Vec<InvokeRegistration>,
    pub required: Vec<(Route, Option<String>)>,
    pub peer: CallContext,
}

pub struct Connection(Arc<Endpoint>);

impl Connection {
    pub fn client(&self) -> Client {
        self.0.client()
    }

    pub fn close(&self) {
        self.0.close();
    }

    pub async fn closed(&self) {
        self.0.closed().await;
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.close();
    }
}

fn unavailable(error: std::io::Error) -> GatewayError {
    GatewayError::new(ErrorCode::OwnerUnavailable, error.to_string())
}

async fn read(reader: &mut (impl AsyncRead + Unpin)) -> Result<Vec<u8>, GatewayError> {
    let length = reader.read_u32().await.map_err(unavailable)? as usize;
    if !(1..=MAX_FRAME).contains(&length) {
        return Err(invalid("invalid frame length"));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await.map_err(unavailable)?;
    Ok(bytes)
}

async fn write(writer: &mut (impl AsyncWrite + Unpin), data: &[u8]) -> Result<(), GatewayError> {
    if !(1..=MAX_FRAME).contains(&data.len()) {
        return Err(invalid("invalid frame length"));
    }
    writer
        .write_u32(data.len() as u32)
        .await
        .map_err(unavailable)?;
    writer.write_all(data).await.map_err(unavailable)
}

/// The listening host owns the socket path and removes it when done.
pub fn listen(path: impl AsRef<Path>) -> std::io::Result<UnixListener> {
    UnixListener::bind(path)
}

pub async fn accept(socket: UnixStream, services: Services) -> Result<Connection, GatewayError> {
    attach(socket, services, true).await
}

pub async fn connect(
    path: impl AsRef<Path>,
    services: Services,
) -> Result<Connection, GatewayError> {
    let socket = UnixStream::connect(path).await.map_err(unavailable)?;
    attach(socket, services, false).await
}

async fn handshake(
    socket: &mut UnixStream,
    generation: &str,
    body: Body,
) -> Result<(), GatewayError> {
    let frame = Frame {
        version: 1,
        generation: generation.into(),
        id: String::new(),
        body: Some(body),
    };
    write(socket, &frame.encode_to_vec()).await
}

async fn attach(
    mut socket: UnixStream,
    services: Services,
    listener: bool,
) -> Result<Connection, GatewayError> {
    let local = Local::new(services.handlers, true)?;
    let manifest = local.manifest.clone();
    let mut generation = String::new();
    if listener {
        generation = uuid::Uuid::new_v4().to_string();
        handshake(&mut socket, &generation, Body::Hello(manifest.clone())).await?;
    }
    let frame = Frame::decode(read(&mut socket).await?.as_slice())
        .map_err(|_| invalid("invalid handshake"))?;
    if frame.version != 1
        || !frame.id.is_empty()
        || frame.generation.is_empty()
        || (listener && frame.generation != generation)
    {
        return Err(invalid("invalid handshake"));
    }
    let remote = match (listener, frame.body) {
        (true, Some(Body::Ready(m))) | (false, Some(Body::Hello(m))) => m,
        _ => return Err(invalid("unexpected handshake frame")),
    };
    for (route, options) in services.required {
        let kind = crate::framed::wire::kind(route.kind);
        let expected = crate::framed::wire::encode_route(route);
        if !remote.routes.iter().any(|entry| {
            entry.kind() == kind
                && entry.route.as_ref() == Some(&expected)
                && entry.options_schema == options
        }) {
            return Err(invalid("missing or incompatible method"));
        }
    }
    let endpoint = Endpoint::attach(
        local,
        frame.generation.clone(),
        remote,
        Role::uds(listener),
        services.peer,
    )?;
    if !listener {
        handshake(&mut socket, &frame.generation, Body::Ready(manifest)).await?;
    }
    tokio::spawn(serve(socket, endpoint.clone()));
    Ok(Connection(endpoint))
}

async fn serve(socket: UnixStream, endpoint: Arc<Endpoint>) {
    let (mut reader, mut writer) = socket.into_split();
    // Each half is polled independently. A reply must never interrupt a partial read.
    let incoming = async {
        while let Ok(data) = read(&mut reader).await {
            if endpoint.send(&data).is_err() {
                break;
            }
        }
    };
    let outgoing = async {
        while let Some(data) = endpoint.receive().await {
            write(&mut writer, &data).await?;
        }
        Ok::<(), GatewayError>(())
    };
    tokio::select! {
        _ = endpoint.closed() => {}
        _ = incoming => {}
        _ = outgoing => {}
    }
    endpoint.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn framing_rejects_invalid_lengths_and_truncation() {
        for bytes in [vec![0], vec![0; 4], vec![0, 144, 0, 1], vec![0, 0, 0, 2, 8]] {
            assert!(read(&mut bytes.as_slice()).await.is_err());
        }
        let mut bytes = vec![];
        write(&mut bytes, &[1, 2]).await.unwrap();
        write(&mut bytes, &[3]).await.unwrap();
        assert_eq!(bytes, [0, 0, 0, 2, 1, 2, 0, 0, 0, 1, 3]);
        let mut reader = bytes.as_slice();
        assert_eq!(read(&mut reader).await.unwrap(), [1, 2]);
        assert_eq!(read(&mut reader).await.unwrap(), [3]);
    }

    #[tokio::test]
    async fn disconnect_interrupts_an_in_flight_call() {
        use crate::MethodKind;
        use std::time::Duration;
        use tokio::sync::Notify;

        let (a, b) = UnixStream::pair().unwrap();
        let route = Route {
            name: "testing.Fixture.Echo".into(),
            input: "testing.Envelope".into(),
            output: "testing.Envelope".into(),
            kind: MethodKind::Unary,
            control_version: 3,
            contract_version: 1,
        };
        let started = Arc::new(Notify::new());
        let notify = started.clone();
        let handler = InvokeRegistration::unary(route.clone(), move |_, client| {
            notify.notify_one();
            async move {
                client.cancellation().cancelled().await;
                Ok(vec![])
            }
        });
        let services = |handlers| Services {
            handlers,
            required: vec![],
            peer: CallContext::trusted("fixture"),
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            let (server, client) = tokio::try_join!(
                accept(a, services(vec![handler])),
                attach(b, services(vec![]), false),
            )
            .unwrap();
            let pending = client.client().invoke(&route, vec![]);
            started.notified().await;
            server.close();
            assert_eq!(pending.await.unwrap_err().code, ErrorCode::OwnerUnavailable);
            client.closed().await;
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn disconnect_releases_idle_remote_stream_without_a_pull() {
        let (a, b) = UnixStream::pair().unwrap();
        let route = Route {
            name: "testing.Fixture.Watch".into(),
            input: "testing.Envelope".into(),
            output: "testing.Changed".into(),
            kind: crate::MethodKind::ServerStreaming,
            control_version: 3,
            contract_version: 1,
        };
        let handler = InvokeRegistration::streaming(route.clone(), |_, _| async {
            Ok(Box::pin(futures_util::stream::pending()) as crate::stream::ByteStream)
        });
        let services = |handlers| Services {
            handlers,
            required: vec![],
            peer: CallContext::trusted("fixture"),
        };
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let (server, client) = tokio::try_join!(
                accept(a, services(vec![handler])),
                attach(b, services(vec![]), false),
            )
            .unwrap();
            let stream = client.client().stream(&route, vec![]).await.unwrap();
            let handle = stream.cancel_handle();
            let mut terminal = handle.life.terminal.subscribe();
            server.close();
            drop(terminal.wait_for(Option::is_some).await.unwrap());
            assert_eq!(
                handle.next().await.unwrap_err().code,
                ErrorCode::OwnerUnavailable
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn oversized_context_ref_returns_resource_exhausted() {
        use crate::MethodKind;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let unary = Route {
            name: "testing.Fixture.Echo".into(),
            input: "testing.Envelope".into(),
            output: "testing.Envelope".into(),
            kind: MethodKind::Unary,
            control_version: 3,
            contract_version: 1,
        };
        let watch = Route {
            name: "testing.Fixture.Watch".into(),
            input: "testing.Envelope".into(),
            output: "testing.Changed".into(),
            kind: MethodKind::ServerStreaming,
            control_version: 3,
            contract_version: 1,
        };

        // Inbound validation matches Go: opt-in is checked before size limit.
        let peer_ctx = CallContext::trusted("fixture").accept_reference(&unary.name);
        let max_ref = vec![0xAB; 64 << 10];
        let oversized = vec![0xAB; (64 << 10) + 1];
        assert_eq!(
            peer_ctx
                .inbound(&unary.name, max_ref.clone())
                .unwrap()
                .reference(),
            max_ref.as_slice()
        );
        assert_eq!(
            peer_ctx
                .inbound(&unary.name, oversized.clone())
                .unwrap_err()
                .code,
            ErrorCode::ResourceExhausted
        );
        assert_eq!(
            peer_ctx
                .inbound(&watch.name, oversized.clone())
                .unwrap_err()
                .code,
            ErrorCode::Unauthorized
        );

        let calls = Arc::new(AtomicUsize::new(0));
        let unary_calls = calls.clone();
        let stream_calls = calls.clone();
        let unary_handler = InvokeRegistration::unary(unary.clone(), move |_, client| {
            let calls = unary_calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(client.context().reference().to_vec())
            }
        });
        let stream_handler = InvokeRegistration::streaming(watch.clone(), move |_, _| {
            let calls = stream_calls.clone();
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                Ok(Box::pin(futures_util::stream::empty()) as crate::stream::ByteStream)
            }
        });

        let (a, b) = UnixStream::pair().unwrap();
        let server_services = Services {
            handlers: vec![unary_handler, stream_handler],
            required: vec![],
            peer: CallContext::trusted("fixture")
                .accept_reference(&unary.name)
                .accept_reference(&watch.name),
        };
        let client_services = Services {
            handlers: vec![],
            required: vec![],
            peer: CallContext::trusted("fixture"),
        };

        tokio::time::timeout(Duration::from_secs(3), async {
            let (_server, conn) = tokio::try_join!(
                accept(a, server_services),
                attach(b, client_services, false),
            )
            .unwrap();
            let base = conn.client();
            let registry = base.registry();

            let bad_client =
                registry.client(CallContext::trusted("caller").with_reference(oversized));
            assert_eq!(
                bad_client.invoke(&unary, vec![]).await.unwrap_err().code,
                ErrorCode::ResourceExhausted
            );
            assert_eq!(
                bad_client.stream(&watch, vec![]).await.err().unwrap().code,
                ErrorCode::ResourceExhausted
            );
            assert_eq!(calls.load(Ordering::SeqCst), 0);

            let ok_client =
                registry.client(CallContext::trusted("caller").with_reference(max_ref.clone()));
            assert_eq!(ok_client.invoke(&unary, vec![]).await.unwrap(), max_ref);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        })
        .await
        .unwrap();
    }
}
