mod account;
mod chat;
mod gateway;
mod gateway_binding;
mod store;

use std::sync::Arc;

use nsh_core::prelude::*;
use xiaowei_mobile::ConnectionSubscription;
use xw_gateway::nsh::Endpoint;

use account::{Account, log_error};

#[cfg(not(feature = "fixture"))]
const SERVER: Option<&str> = Some("https://xiaowei.tctony.com");

#[cfg(feature = "fixture")]
const SERVER: Option<&str> = option_env!("XIAOWEI_NSH_FIXTURE_SERVER");

#[cfg(all(debug_assertions, not(feature = "fixture")))]
const LOCAL_SERVER: Option<&str> = Some("http://127.0.0.1:10001");

#[cfg(all(debug_assertions, feature = "fixture"))]
const LOCAL_SERVER: Option<&str> = option_env!("XIAOWEI_NSH_FIXTURE_LOCAL_SERVER");

type Result<T> = std::result::Result<T, String>;

fn server_address(local: bool) -> Result<&'static str> {
    if local {
        #[cfg(debug_assertions)]
        return LOCAL_SERVER.ok_or_else(|| "缺少本地测试服务器配置".into());
        #[cfg(not(debug_assertions))]
        return Err("当前版本不支持本地服务器".into());
    }
    SERVER.ok_or_else(|| "缺少测试服务器配置".into())
}

/// Owns the Gateway and native resources of one NSH surface.
#[class]
struct GatewayEndpoint {
    endpoint: Arc<Endpoint>,
    account: Arc<Account>,
    subscription: Arc<ConnectionSubscription>,
}

impl GatewayEndpoint {
    fn stop(&self) {
        self.subscription.close();
        self.account.cancel();
        self.endpoint.close();
    }
}

impl Drop for GatewayEndpoint {
    fn drop(&mut self) {
        self.stop();
    }
}

#[class]
impl GatewayEndpoint {
    /// Exchange service manifests. The first receive returns ready.
    pub async fn open(hello: Vec<u8>, local: bool) -> Result<Self> {
        background(async move {
            let account = Arc::new(Account::open(server_address(local)?)?);
            let subscription = account.client.subscribe_connection().map_err(log_error)?;
            let endpoint = Endpoint::open(&hello, gateway::handlers(&account))
                .map_err(|error| error.to_string())?;
            tokio::spawn(gateway::observe(subscription.clone(), endpoint.client()));
            Ok(Self {
                endpoint,
                account,
                subscription,
            })
        })
        .await
        .map_err(join_error)?
    }

    /// Accept a single Gateway frame without blocking the JS engine.
    pub fn send(&self, bytes: Vec<u8>) -> Result<()> {
        self.endpoint
            .send(&bytes)
            .map_err(|error| error.to_string())
    }

    /// Wait for the next frame from Rust or the end of this surface.
    pub async fn receive(this: Instance<Self>) -> Option<Vec<u8>> {
        let endpoint = this.with(|surface| surface.endpoint.clone());
        endpoint.receive().await
    }

    /// Stop dispatch, cancel active operations and settle native account work.
    pub async fn close(this: Instance<Self>) -> Result<()> {
        let account = this.with(|surface| {
            surface.stop();
            surface.account.clone()
        });
        background(async move { account.close().await })
            .await
            .map_err(join_error)?
    }
}

fn join_error(_: tokio::task::JoinError) -> String {
    log::error!("Gateway task did not complete");
    "操作未完成，请重试".into()
}

#[native_module("xiaowei-mobile-nsh")]
fn mobile(registry: &mut Registry) {
    registry.class::<GatewayEndpoint>();
}

#[cfg(all(test, not(feature = "fixture")))]
mod tests {
    use super::*;

    #[test]
    fn local_target_requires_debug_build() {
        assert_eq!(server_address(false).unwrap(), SERVER.unwrap());
        if cfg!(debug_assertions) {
            assert_eq!(server_address(true).unwrap(), "http://127.0.0.1:10001");
        } else {
            assert!(server_address(true).is_err());
        }
    }
}
