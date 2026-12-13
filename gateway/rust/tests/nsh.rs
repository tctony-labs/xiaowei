#![cfg(feature = "nsh")]

use std::time::Duration;

use prost::Message;
use proto_gateway_rs::xiaowei::gateway::v1::{self as pb, Frame, frame::Body, result::Outcome};
use proto_testing_rs::testing::Envelope;
use xw_gateway::{ErrorCode, Route, nsh::Endpoint};

#[allow(dead_code)]
mod fixture_bindings;
use fixture_bindings::{testing_fixture_service as local, testing_peer_fixture_service as js};

fn frame(id: &str, body: Body) -> Vec<u8> {
    Frame {
        version: 1,
        generation: "test".into(),
        id: id.into(),
        body: Some(body),
    }
    .encode_to_vec()
}

fn route(route: Route) -> pb::Route {
    pb::Route {
        name: route.name,
        input: route.input,
        output: route.output,
        control_version: route.control_version,
        contract_version: route.contract_version,
    }
}

fn hello() -> Vec<u8> {
    frame(
        "",
        Body::Hello(pb::Manifest {
            routes: vec![pb::RouteRegistration {
                route: Some(route(js::ECHO.route())),
                kind: pb::MethodKind::Unary as i32,
                timeout_ms: 3000,
                max_concurrency: 1,
                ..Default::default()
            }],
            events: vec![],
        }),
    )
}

async fn next(endpoint: &Endpoint) -> Frame {
    let bytes = tokio::time::timeout(Duration::from_secs(2), endpoint.receive())
        .await
        .unwrap()
        .unwrap();
    Frame::decode(bytes.as_slice()).unwrap()
}

fn request(id: &str, payload: Vec<u8>) -> Vec<u8> {
    frame(
        id,
        Body::Invoke(pb::Call {
            route: Some(route(local::ECHO.route())),
            payload,
            ..Default::default()
        }),
    )
}

#[tokio::test]
async fn invalid_hello_generation_and_truncation_end_the_session() {
    assert!(Endpoint::open(&[0x22, 0x01], vec![]).is_err());
    assert!(
        Endpoint::open(
            &hello(),
            vec![js::ECHO.handler(|value, _| async move { Ok(value) })]
        )
        .is_err()
    );

    let mut stale = Frame::decode(request("t:1", vec![]).as_slice()).unwrap();
    stale.generation = "old".into();
    for bad in [stale.encode_to_vec(), vec![0x22, 1], hello()] {
        let endpoint = Endpoint::open(&hello(), vec![]).unwrap();
        assert!(matches!(next(&endpoint).await.body, Some(Body::Ready(_))));
        assert!(endpoint.send(&bad).is_err());
        assert!(endpoint.receive().await.is_none());
    }
}

#[tokio::test]
async fn nested_rust_to_js_call_preserves_the_original_id_and_empty_data() {
    let handler =
        local::ECHO.handler(|value, client| async move { js::ECHO.call(&client, value).await });
    let endpoint = Endpoint::open(&hello(), vec![handler]).unwrap();
    let Some(Body::Ready(ready)) = next(&endpoint).await.body else {
        panic!()
    };
    assert_eq!(ready.routes[0].route, Some(route(local::ECHO.route())));
    let bytes = Envelope {
        id: u64::MAX,
        ..Default::default()
    }
    .encode_to_vec();
    endpoint.send(&request("t:1", bytes.clone())).unwrap();
    let reverse = next(&endpoint).await;
    let Some(Body::Invoke(call)) = reverse.body else {
        panic!()
    };
    assert_eq!(call.route, Some(route(js::ECHO.route())));
    assert_eq!(call.payload, bytes);
    let response = Body::Result(pb::Result {
        outcome: Some(Outcome::Data(vec![])),
    });
    endpoint
        .send(&frame(&reverse.id, response.clone()))
        .unwrap();
    assert_eq!(
        next(&endpoint).await.encode_to_vec(),
        frame("t:1", response)
    );
    endpoint.close();
}

#[tokio::test]
async fn cancelling_and_closing_release_calls_in_both_directions() {
    let handler = local::ECHO.handler(|_, client| async move {
        client.cancellation().cancelled().await;
        Ok(Envelope::default())
    });
    let endpoint = Endpoint::open(&hello(), vec![handler]).unwrap();
    next(&endpoint).await;
    endpoint.send(&request("t:1", vec![])).unwrap();
    endpoint
        .send(&frame("t:2", Body::InvokeCancel("t:1".into())))
        .unwrap();
    let mut replies = vec![next(&endpoint).await, next(&endpoint).await];
    replies.sort_by(|a, b| a.id.cmp(&b.id));
    let Some(Body::Result(result)) = &replies[0].body else {
        panic!()
    };
    assert!(matches!(&result.outcome, Some(Outcome::Error(e)) if e.code == "CANCELLED"));
    assert_eq!(
        replies[1].body,
        Some(Body::Result(pb::Result {
            outcome: Some(Outcome::Ack(()))
        }))
    );

    let client = endpoint.client();
    let pending = js::ECHO.call(&client, Envelope::default());
    let original = next(&endpoint).await;
    pending.cancel();
    assert_eq!(pending.await.unwrap_err().code, ErrorCode::Cancelled);
    assert_eq!(
        next(&endpoint).await.body,
        Some(Body::InvokeCancel(original.id))
    );
    let pending = js::ECHO.call(&client, Envelope::default());
    next(&endpoint).await;
    endpoint.close();
    endpoint.close();
    assert_eq!(pending.await.unwrap_err().code, ErrorCode::OwnerUnavailable);
    assert!(endpoint.receive().await.is_none());
}

#[tokio::test]
async fn stream_registration_pull_and_cancel_share_the_nsh_endpoint() {
    let watch = local::WATCH.handler(|value, _| async move {
        let item = proto_testing_rs::testing::Changed { value: Some(value) };
        Ok(futures_util::stream::repeat(Ok(item)))
    });
    let endpoint = Endpoint::open(&hello(), vec![watch]).unwrap();
    let Some(Body::Ready(manifest)) = next(&endpoint).await.body else {
        panic!("missing ready");
    };
    let policy = manifest.routes[0].stream_policy.clone().unwrap();
    let open = Body::StreamOpen(pb::Call {
        route: Some(route(local::WATCH.route())),
        payload: Envelope::default().encode_to_vec(),
        ..Default::default()
    });
    let data = proto_testing_rs::testing::Changed {
        value: Some(Envelope::default()),
    };
    for (id, body, expected) in [
        ("t:1", open, Outcome::Opened(policy)),
        (
            "t:2",
            Body::StreamNext("t:1".into()),
            Outcome::Data(data.encode_to_vec()),
        ),
        ("t:3", Body::StreamCancel("t:1".into()), Outcome::Ack(())),
    ] {
        endpoint.send(&frame(id, body)).unwrap();
        let response = next(&endpoint).await;
        assert_eq!(response.id, id);
        let Some(Body::Result(result)) = response.body else {
            panic!("missing result");
        };
        assert_eq!(result.outcome, Some(expected));
    }
    endpoint.close();
}
