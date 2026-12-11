mod account;
mod store;

use std::sync::Arc;

use nsh_core::prelude::*;
use xiaowei_mobile::{Authentication, ConnectionSubscription, Status};

use account::{Account, AccountView, Action, log_error};

#[cfg(not(feature = "fixture"))]
const SERVER: Option<&str> = Some("https://xiaowei.tctony.com");

#[cfg(feature = "fixture")]
const SERVER: Option<&str> = option_env!("XIAOWEI_NSH_FIXTURE_SERVER");

type Result<T> = std::result::Result<T, String>;

#[derive(Debug, Clone, Copy, PropEnum)]
enum LinkStatus {
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
}

#[derive(JsObject)]
struct LinkSnapshot {
    status: LinkStatus,
    generation: u64,
    rejected: bool,
}

/// Owns the mobile account and its connection subscription for one app surface.
#[class]
struct AccountSession {
    account: Arc<Account>,
    subscription: Arc<ConnectionSubscription>,
}

impl Drop for AccountSession {
    fn drop(&mut self) {
        self.subscription.close();
        self.account.cancel();
    }
}

#[class]
impl AccountSession {
    /// Opens platform storage and initializes the mobile client.
    pub async fn open() -> Result<Self> {
        background(async {
            let server = SERVER.ok_or("缺少测试服务器配置")?;
            let account = Arc::new(Account::open(server)?);
            let subscription = account.client.subscribe_connection().map_err(log_error)?;
            Ok(Self {
                account,
                subscription,
            })
        })
        .await
        .map_err(join_error)?
    }

    /// Returns the configured server address.
    pub fn server(&self) -> String {
        SERVER.unwrap_or_default().into()
    }

    /// Restores the active connection using persisted credentials.
    pub async fn activate(this: Instance<Self>) -> Result<AccountView> {
        let account = this.with(|session| session.account.clone());
        background(async move { account.activate().await })
            .await
            .map_err(join_error)?
    }

    /// Cancels the in-flight account operation before suspending.
    pub fn cancel(&self) {
        self.account.cancel();
    }

    /// Waits for account cleanup and suspends the connection.
    pub async fn pause(this: Instance<Self>) -> Result<()> {
        let account = this.with(|session| session.account.clone());
        background(async move { account.pause().await })
            .await
            .map_err(join_error)?
    }

    /// Signs in and persists the resulting session before connecting.
    pub async fn login(
        this: Instance<Self>,
        email: String,
        password: String,
        device_name: String,
    ) -> Result<AccountView> {
        let account = this.with(|session| session.account.clone());
        background(async move { account.login(email, password, device_name).await })
            .await
            .map_err(join_error)?
    }

    /// Restores, maintains, or ends the current session.
    pub async fn perform(this: Instance<Self>, action: Action) -> Result<AccountView> {
        let account = this.with(|session| session.account.clone());
        background(async move { account.perform(action).await })
            .await
            .map_err(join_error)?
    }

    /// Waits for the next connection snapshot.
    pub async fn next_connection(this: Instance<Self>) -> Result<Option<LinkSnapshot>> {
        let subscription = this.with(|session| session.subscription.clone());
        let next = subscription.next().await.map_err(log_error)?;
        Ok(next.map(|value| {
            let status = match value.status {
                Status::Disconnected => LinkStatus::Disconnected,
                Status::Connecting => LinkStatus::Connecting,
                Status::Connected => LinkStatus::Connected,
                Status::Reconnecting => LinkStatus::Reconnecting,
            };
            log::info!(
                "[{}:{}] Connection changed status={status:?}",
                file!(),
                line!()
            );
            LinkSnapshot {
                status,
                generation: value.generation,
                rejected: value.authentication == Some(Authentication::Rejected),
            }
        }))
    }

    /// Closes the subscription and waits for client shutdown.
    pub async fn close(this: Instance<Self>) -> Result<()> {
        let account = this.with(|session| {
            session.subscription.close();
            session.account.cancel();
            session.account.clone()
        });
        background(async move { account.close().await })
            .await
            .map_err(join_error)?
    }
}

fn join_error(_: tokio::task::JoinError) -> String {
    log::error!("Account task did not complete");
    "操作未完成，请重试".into()
}

#[native_module("xiaowei-mobile-nsh")]
fn mobile(registry: &mut Registry) {
    registry.class::<AccountSession>();
}
