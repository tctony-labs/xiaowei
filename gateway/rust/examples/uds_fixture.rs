#[allow(dead_code)]
#[path = "../tests/fixture_bindings.rs"]
mod fixture_bindings;

use fixture_bindings::{testing_fixture_service as local, testing_peer_fixture_service as peer};
use futures_util::{StreamExt, stream};
use proto_testing_rs::testing::{Changed, Envelope};
use xw_gateway::{CallContext, ErrorCode, GatewayError, uds};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    let path = &args[2];
    let listener = args[1] == "listen";
    let (handler, required) = if listener {
        let handler = local::ECHO
            .handler(|request, client| async move { peer::ECHO.call(&client, request).await });
        (handler, peer::ECHO.route())
    } else {
        let handler = peer::ECHO.handler(|request, _| async move {
            if request.id == 2 {
                return Err(GatewayError::new(ErrorCode::NotFound, "missing"));
            }
            Ok(request)
        });
        (handler, local::ECHO.route())
    };
    let mut services = uds::Services {
        handlers: vec![handler],
        required: vec![(required, None)],
        peer: CallContext::trusted("fixture"),
    };
    if listener {
        let watch = local::WATCH.handler(|request, client| async move {
            if request.id == 3 {
                peer::ECHO.call(&client, request.clone()).await?;
            }
            let callback = stream::once(async move {
                peer::ECHO.call(&client, request).await?;
                Ok(Changed::default())
            });
            let second = Changed {
                value: Some(Envelope {
                    id: 1,
                    ..Default::default()
                }),
            };
            Ok(callback.chain(stream::iter([Ok(second)])))
        });
        services.handlers.push(watch);
        let server = uds::listen(path)?;
        println!("ready");
        let (socket, _) = server.accept().await?;
        let connection = uds::accept(socket, services).await?;
        connection.closed().await;
        std::fs::remove_file(path)?;
    } else {
        services.required.push((local::WATCH.route(), None));
        let connection = uds::connect(path, services).await?;
        let client = connection.client();
        let mut stream = local::WATCH.stream(&client, Envelope::default()).await?;
        assert_eq!(stream.next().await.unwrap()?, Changed::default());
        assert_eq!(stream.next().await.unwrap()?.value.unwrap().id, 1);
        assert!(stream.next().await.is_none());
        let mut failed = local::WATCH
            .stream(
                &client,
                Envelope {
                    id: 2,
                    ..Default::default()
                },
            )
            .await?;
        assert_eq!(
            failed.next().await.unwrap().unwrap_err().code,
            ErrorCode::NotFound
        );
        for id in [0, 1, 2] {
            let request = Envelope {
                id,
                ..Default::default()
            };
            let result = local::ECHO.call(&client, request.clone()).await;
            if id == 2 {
                assert_eq!(result.unwrap_err().code, ErrorCode::NotFound);
            } else {
                assert_eq!(result?, request);
            }
        }
    }
    Ok(())
}
