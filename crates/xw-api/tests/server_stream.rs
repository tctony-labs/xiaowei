use xw_api::{Client, RequestContext, Target, Transport, contract::Method};

const OBSERVE: &str = "xiaowei.server.Assistant.Observe";

#[tokio::test]
async fn streaming_requires_a_stream_method_and_an_authenticated_socket() {
    let client = Client::new().unwrap();
    let mut context = RequestContext::new(Target::default());
    assert!(Method::resolve(OBSERVE).is_err());
    let error = client
        .stream("xiaowei.server.Assistant.Send", &[], &context)
        .await
        .err()
        .unwrap();
    assert_eq!(error.category, "argument");

    context.options.transport = Transport::Http;
    let error = client.stream(OBSERVE, &[], &context).await.err().unwrap();
    assert_eq!(error.category, "argument");

    context.options.transport = Transport::Auto;
    let error = client.stream(OBSERVE, &[], &context).await.err().unwrap();
    assert_eq!(error.category, "credentials");

    context.cancellation.cancel();
    let error = client.stream(OBSERVE, &[], &context).await.err().unwrap();
    assert_eq!(error.category, "cancelled");
    client.close().await;
}
