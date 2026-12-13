use std::sync::Arc;

use proto_mobile_rs::xiaowei::mobile::{AccountAction, ConnectionSnapshot, ConnectionStatus};
use xiaowei_mobile::{Authentication, ConnectionSubscription, Status};
use xw_gateway::{Client, ErrorCode, GatewayError, InvokeRegistration};

use crate::account::{Account, Action, log_error};
use crate::chat;
use crate::gateway_binding::{
    xiaowei_mobile_account_service as account, xiaowei_mobile_chat_service as chat_api,
    xiaowei_mobile_connection_observer_service as observer,
};

fn failure(message: String) -> GatewayError {
    GatewayError::new(ErrorCode::HandlerError, message)
}

fn action(value: i32) -> Result<Action, GatewayError> {
    match AccountAction::try_from(value) {
        Ok(AccountAction::Restore) => Ok(Action::Restore),
        Ok(AccountAction::ForceRestore) => Ok(Action::ForceRestore),
        Ok(AccountAction::Maintain) => Ok(Action::Maintain),
        Ok(AccountAction::Logout) => Ok(Action::Logout),
        _ => Err(GatewayError::new(
            ErrorCode::InvalidArgument,
            "invalid account action",
        )),
    }
}

pub fn handlers(account: &Arc<Account>) -> Vec<InvokeRegistration> {
    let activate = account.clone();
    let pause = account.clone();
    let login = account.clone();
    let perform = account.clone();
    let observe = account.client.clone();
    let send = account.client.clone();
    let stop = account.client.clone();

    let mut updates = chat_api::OBSERVE.handler(move |(), _| {
        let client = observe.clone();
        async move { chat::observe(&client).await }
    });
    // The conversation can be idle between turns.
    updates.stream_policy.producer_idle_ms = 2_147_483_647;

    vec![
        updates,
        chat_api::SEND.handler(move |input, _| {
            let client = send.clone();
            async move { chat::send(&client, input).await }
        }),
        chat_api::STOP.handler(move |input, _| {
            let client = stop.clone();
            async move { chat::stop(&client, input).await }
        }),
        account::ACTIVATE.handler(move |(), _| {
            let account = activate.clone();
            async move { account.activate().await.map_err(failure) }
        }),
        account::PAUSE.handler(move |(), _| {
            let account = pause.clone();
            async move { account.pause().await.map_err(failure) }
        }),
        account::LOGIN.handler(move |request, _| {
            let account = login.clone();
            async move { account.login(request).await.map_err(failure) }
        }),
        account::PERFORM.handler(move |request, _| {
            let account = perform.clone();
            async move {
                account
                    .perform(action(request.action)?)
                    .await
                    .map_err(failure)
            }
        }),
    ]
}

pub async fn observe(subscription: Arc<ConnectionSubscription>, client: Client) {
    while let Some(snapshot) = match subscription.next().await {
        Ok(snapshot) => snapshot,
        Err(error) => {
            log_error(error);
            return;
        }
    } {
        let status = match snapshot.status {
            Status::Disconnected => ConnectionStatus::Disconnected,
            Status::Connecting => ConnectionStatus::Connecting,
            Status::Connected => ConnectionStatus::Connected,
            Status::Reconnecting => ConnectionStatus::Reconnecting,
        };
        let update = ConnectionSnapshot {
            status: status.into(),
            generation: snapshot.generation,
            rejected: snapshot.authentication == Some(Authentication::Rejected),
        };
        log::info!(
            "[{}:{}] Connection changed status={status:?}",
            file!(),
            line!()
        );
        if let Err(error) = observer::CHANGED.call(&client, update).await {
            if error.code == ErrorCode::OwnerUnavailable {
                return;
            }
            log::warn!("Connection notification failed code={:?}", error.code);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_missing_and_unknown_account_actions() {
        for value in [AccountAction::Unspecified as i32, 1000] {
            let error = action(value).err().expect("invalid action");
            assert_eq!(error.code, ErrorCode::InvalidArgument);
        }
    }
}
