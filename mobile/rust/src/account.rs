use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use prost::Message;
use proto_mobile_rs::xiaowei::mobile::{AccountView, LoginRequest as MobileLoginRequest};
use proto_server_rs::xiaowei::server::{
    AuthErrorCode, Authenticated, ErrorCode, LoginRequest, PasswordLogin, login_request,
};
use xiaowei_mobile::{AccountOperation, AccountOutcome, MobileClient, SessionContext};

use crate::store::Store;

type Result<T> = std::result::Result<T, String>;

const DEVICE_ID_KEY: &str = "device-id";
const UNAUTHENTICATED: i32 = ErrorCode::Unauthenticated as i32;
const SUCCESS: i32 = ErrorCode::Success as i32;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Action {
    Restore,
    ForceRestore,
    Maintain,
    Logout,
}

#[derive(PartialEq)]
struct Credentials {
    data: Vec<u8>,
    email: String,
}

impl Credentials {
    fn decode(data: Vec<u8>, device_id: &str) -> Result<Self> {
        let session = Authenticated::decode(data.as_slice()).ok();
        let Some(session) = session else {
            return Err("登录信息无效".into());
        };
        let user = session.user.filter(|user| !user.user_id.is_empty());
        let device = session
            .device
            .filter(|device| device.device_id == device_id);
        let tokens = session.tokens.filter(|tokens| {
            !tokens.session_id.is_empty()
                && !tokens.access_token.is_empty()
                && !tokens.refresh_token.is_empty()
        });
        match (user, device, tokens) {
            (Some(user), Some(_), Some(_)) => Ok(Self {
                data,
                email: user.email,
            }),
            _ => Err("登录信息无效".into()),
        }
    }
}

struct State {
    device_id: String,
    saved: Option<Credentials>,
    checkpoint: Option<Credentials>,
    remove_on_retry: bool,
}

pub(crate) struct Account {
    pub client: Arc<MobileClient>,
    store: Store,
    server: &'static str,
    state: tokio::sync::Mutex<State>,
    operation: Mutex<Option<Arc<AccountOperation>>>,
    active: AtomicBool,
}

fn server_login_request(device_id: &str, input: MobileLoginRequest) -> LoginRequest {
    LoginRequest {
        device_id: device_id.into(),
        device_name: input.device_name,
        thirdparty_bind_token: None,
        credential: Some(login_request::Credential::Password(PasswordLogin {
            email: input.email,
            password: input.password,
        })),
    }
}

impl Account {
    fn view(
        &self,
        state: &State,
        next_maintenance_at_ms: i64,
        error: Option<String>,
    ) -> AccountView {
        AccountView {
            server: self.server.into(),
            email: state.saved.as_ref().map(|entry| entry.email.clone()),
            next_maintenance_at_ms,
            error,
        }
    }

    pub fn open(server: &'static str) -> Result<Self> {
        let store = Store::new()?;
        let device_id = match store.read(DEVICE_ID_KEY)? {
            Some(value) => String::from_utf8(value).map_err(|_| "设备标识无效")?,
            None => {
                #[cfg(not(feature = "fixture"))]
                let id = uuid::Uuid::new_v4().to_string();
                #[cfg(feature = "fixture")]
                let id = "00000000-0000-4000-8000-000000000001".to_owned();
                store.write(DEVICE_ID_KEY, id.as_bytes())?;
                id
            }
        };
        let session_key = format!("session:{server}");
        let saved = match store.read(&session_key)? {
            Some(data) => match Credentials::decode(data, &device_id) {
                Ok(credentials) => {
                    log::info!("[{}:{}] Saved session loaded", file!(), line!());
                    Some(credentials)
                }
                Err(_) => {
                    store.delete(&session_key)?;
                    log::warn!("[{}:{}] Invalid saved session removed", file!(), line!());
                    None
                }
            },
            None => None,
        };
        Ok(Self {
            client: MobileClient::new().map_err(log_error)?,
            store,
            server,
            state: tokio::sync::Mutex::new(State {
                device_id,
                saved,
                checkpoint: None,
                remove_on_retry: false,
            }),
            operation: Mutex::new(None),
            active: AtomicBool::new(false),
        })
    }

    pub async fn activate(&self) -> Result<AccountView> {
        let mut state = self.state.lock().await;
        self.active.store(true, Ordering::SeqCst);
        let pending = if state.remove_on_retry {
            self.remove(&mut state)
        } else {
            self.save_checkpoint(&mut state)
        };
        let next = self.apply(&state, pending.is_ok()).await?;
        Ok(self.view(&state, next, pending.err()))
    }

    pub fn cancel(&self) {
        self.active.store(false, Ordering::SeqCst);
        if let Some(operation) = &*self.operation.lock().unwrap() {
            operation.cancel();
        }
    }

    pub async fn pause(&self) -> Result<()> {
        self.cancel();
        let _state = self.state.lock().await;
        self.client.suspend().await.map_err(log_error)
    }

    pub async fn close(&self) -> Result<()> {
        let _state = self.state.lock().await;
        self.client.close().await.map_err(log_error)
    }

    pub async fn login(&self, input: MobileLoginRequest) -> Result<AccountView> {
        let mut state = self.state.lock().await;
        if !self.is_active() || state.saved.is_some() {
            return Ok(self.view(&state, 0, None));
        }
        let request = server_login_request(&state.device_id, input);
        let operation = self
            .client
            .login(self.context(None, false), request.encode_to_vec())
            .map_err(log_error)?;
        let outcome = self.drive(&mut state, operation, false).await?;
        if outcome.code != SUCCESS {
            let message = if outcome.code == AuthErrorCode::InvalidCredentials as i32 {
                "邮箱或密码错误"
            } else {
                "暂时无法登录，请重试"
            };
            return Ok(self.view(&state, 0, Some(message.into())));
        }

        let data = outcome.authenticated.ok_or("登录响应缺少会话")?;
        let credentials = Credentials::decode(data, &state.device_id)?;
        if !self.is_active() {
            self.revoke(credentials.data).await;
            return Ok(self.view(&state, 0, None));
        }
        if let Err(error) = self.store.write(&self.session_key(), &credentials.data) {
            self.revoke(credentials.data).await;
            return Ok(self.view(&state, 0, Some(error)));
        }
        state.saved = Some(credentials);
        log::info!("[{}:{}] Login session saved", file!(), line!());
        let next = self.apply(&state, true).await?;
        Ok(self.view(&state, next, None))
    }

    pub async fn perform(&self, action: Action) -> Result<AccountView> {
        let mut state = self.state.lock().await;
        if !self.is_active() {
            return Ok(self.view(&state, 0, None));
        }
        if state.remove_on_retry {
            self.remove(&mut state)?;
            self.apply(&state, false).await?;
            return Ok(self.view(&state, 0, None));
        }
        self.save_checkpoint(&mut state)?;
        let Some(saved) = state.saved.as_ref() else {
            return Ok(self.view(&state, 0, None));
        };
        let context = self.context(Some(saved.data.clone()), true);
        // A previous save failure may have disconnected the active client.
        self.client
            .set_session(context.clone())
            .await
            .map_err(log_error)?;
        let operation = match action {
            Action::Restore => self.client.restore(context, false),
            Action::ForceRestore => self.client.restore(context, true),
            Action::Maintain => self.client.maintain(context, false),
            Action::Logout => self.client.logout(context),
        }
        .map_err(log_error)?;
        let outcome = match self.drive(&mut state, operation, true).await {
            Ok(outcome) => outcome,
            Err(error) => {
                if state.checkpoint.is_some() {
                    self.apply(&state, false).await?;
                }
                return Err(error);
            }
        };
        if outcome.code == UNAUTHENTICATED || (action == Action::Logout && outcome.code == SUCCESS)
        {
            state.remove_on_retry = true;
            self.apply(&state, false).await?;
            self.remove(&mut state)?;
            return Ok(self.view(
                &state,
                0,
                (outcome.code == UNAUTHENTICATED).then(|| "登录已过期，请重新登录".into()),
            ));
        }
        if outcome.code == SUCCESS {
            let next = self.apply(&state, true).await?;
            return Ok(self.view(&state, next, None));
        }
        let message = if action == Action::Logout {
            "暂时无法退出，请重试"
        } else {
            "暂时无法连接，请重试"
        };
        Ok(self.view(&state, 0, Some(message.into())))
    }

    async fn drive(
        &self,
        state: &mut State,
        operation: Arc<AccountOperation>,
        keep_session: bool,
    ) -> Result<AccountOutcome> {
        {
            let mut current = self.operation.lock().unwrap();
            *current = Some(operation.clone());
            if !self.is_active() {
                operation.cancel();
            }
        }
        let result = async {
            let mut reply = operation.run().await.map_err(log_error)?;
            loop {
                if keep_session && reply.code == SUCCESS {
                    self.accept(state, reply.authenticated.clone()).await?;
                }
                if !self.is_active() || reply.code != SUCCESS || !reply.checkpoint {
                    return Ok(reply);
                }
                reply = operation
                    .resume(reply.credential_version)
                    .await
                    .map_err(log_error)?;
            }
        }
        .await;
        operation.cancel();
        let settled = async {
            if keep_session {
                let reply = operation.settled_result().await.map_err(log_error)?;
                self.accept(state, reply.authenticated).await?;
            }
            Ok::<_, String>(())
        }
        .await;
        let closed = operation.close().await.map_err(log_error);
        *self.operation.lock().unwrap() = None;
        result.and_then(|reply| {
            settled?;
            closed?;
            Ok(reply)
        })
    }

    async fn accept(&self, state: &mut State, data: Option<Vec<u8>>) -> Result<()> {
        if let Some(data) = data {
            let updated = Credentials::decode(data, &state.device_id)?;
            if state.saved.as_ref() != Some(&updated) {
                state.checkpoint = Some(updated);
                self.save_checkpoint(state)?;
                if self.is_active() {
                    self.apply(state, true).await?;
                }
            }
        }
        Ok(())
    }

    fn save_checkpoint(&self, state: &mut State) -> Result<()> {
        if let Some(credentials) = &state.checkpoint {
            self.store.write(&self.session_key(), &credentials.data)?;
            state.saved = state.checkpoint.take();
            log::info!("[{}:{}] Credential checkpoint saved", file!(), line!());
        }
        Ok(())
    }

    fn remove(&self, state: &mut State) -> Result<()> {
        self.store.delete(&self.session_key())?;
        state.saved = None;
        state.checkpoint = None;
        state.remove_on_retry = false;
        log::info!("[{}:{}] Local session removed", file!(), line!());
        Ok(())
    }

    async fn revoke(&self, data: Vec<u8>) {
        let result = async {
            let operation = self.client.revoke(self.context(Some(data), false))?;
            let outcome = operation.run().await;
            let close = operation.close().await;
            close?;
            outcome
        }
        .await;
        match result {
            Ok(outcome) => log::info!("Uncommitted login revocation code={}", outcome.code),
            Err(_) => log::warn!("Uncommitted login revocation failed"),
        }
    }

    async fn apply(&self, state: &State, connect: bool) -> Result<i64> {
        let saved = state.saved.as_ref().map(|saved| saved.data.clone());
        self.client
            .set_session(self.context(saved, connect && !state.remove_on_retry))
            .await
            .map_err(log_error)
    }

    fn context(&self, authenticated: Option<Vec<u8>>, connect: bool) -> SessionContext {
        SessionContext {
            server: self.server.into(),
            connect: connect && authenticated.is_some() && self.is_active(),
            authenticated,
        }
    }

    fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    fn session_key(&self) -> String {
        format!("session:{}", self.server)
    }
}

pub(crate) fn log_error(error: xiaowei_mobile::MobileError) -> String {
    match error {
        xiaowei_mobile::MobileError::Core { code, .. } => {
            log::warn!(
                "[{}:{}] Mobile account operation failed code={code}",
                file!(),
                line!()
            );
        }
        xiaowei_mobile::MobileError::Local { kind, .. } => {
            log::warn!(
                "[{}:{}] Mobile account operation failed kind={kind:?}",
                file!(),
                line!()
            );
        }
    }
    "操作未完成，请重试".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_login_uses_native_device_and_preserves_password() {
        let input = MobileLoginRequest {
            email: "user@example.com".into(),
            password: " keep spaces ".into(),
            device_name: "iPhone".into(),
        };
        let request = server_login_request("native-device", input);
        let bytes = request.encode_to_vec();
        let decoded = LoginRequest::decode(bytes.as_slice()).unwrap();

        assert_eq!(decoded.device_id, "native-device");
        assert_eq!(decoded.device_name, "iPhone");
        assert!(decoded.thirdparty_bind_token.is_none());
        let Some(login_request::Credential::Password(login)) = decoded.credential else {
            panic!("expected password login");
        };
        assert_eq!(login.email, "user@example.com");
        assert_eq!(login.password, " keep spaces ");
    }
}
