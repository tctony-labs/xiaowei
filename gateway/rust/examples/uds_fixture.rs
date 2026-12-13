#[allow(dead_code)]
#[path = "../tests/fixture_bindings.rs"]
mod fixture_bindings;

use fixture_bindings::{testing_fixture_service as local, testing_peer_fixture_service as peer};
use proto_testing_rs::testing::Envelope;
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
    let services = uds::Services {
        handlers: vec![handler],
        required: vec![(required, None)],
        peer: CallContext::trusted("fixture"),
    };
    if listener {
        let server = uds::listen(path)?;
        println!("ready");
        let (socket, _) = server.accept().await?;
        let connection = uds::accept(socket, services).await?;
        connection.closed().await;
        std::fs::remove_file(path)?;
    } else {
        let connection = uds::connect(path, services).await?;
        let client = connection.client();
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
