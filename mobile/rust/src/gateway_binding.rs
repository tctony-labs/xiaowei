// Generated Gateway bindings. Do not edit.
#[rustfmt::skip]
pub mod xiaowei_mobile_account_service {
    pub const ACTIVATE: xw_gateway::binding::Method<(), proto_mobile_rs::xiaowei::mobile::AccountView> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Account.Activate", xw_gateway::MethodKind::Unary);
    pub const PAUSE: xw_gateway::binding::Method<(), ()> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Account.Pause", xw_gateway::MethodKind::Unary);
    pub const LOGIN: xw_gateway::binding::Method<proto_mobile_rs::xiaowei::mobile::LoginRequest, proto_mobile_rs::xiaowei::mobile::AccountView> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Account.Login", xw_gateway::MethodKind::Unary);
    pub const PERFORM: xw_gateway::binding::Method<proto_mobile_rs::xiaowei::mobile::AccountOperation, proto_mobile_rs::xiaowei::mobile::AccountView> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Account.Perform", xw_gateway::MethodKind::Unary);
}
#[rustfmt::skip]
pub mod xiaowei_mobile_connection_observer_service {
    pub const CHANGED: xw_gateway::binding::Method<proto_mobile_rs::xiaowei::mobile::ConnectionSnapshot, ()> =
        xw_gateway::binding::Method::new("xiaowei.mobile.ConnectionObserver.Changed", xw_gateway::MethodKind::Unary);
}
#[rustfmt::skip]
pub mod xiaowei_mobile_chat_service {
    pub const OBSERVE: xw_gateway::binding::StreamMethod<(), proto_mobile_rs::xiaowei::mobile::ChatUpdate> =
        xw_gateway::binding::StreamMethod::new("xiaowei.mobile.Chat.Observe");
    pub const SEND: xw_gateway::binding::Method<proto_mobile_rs::xiaowei::mobile::ChatInput, proto_mobile_rs::xiaowei::mobile::ChatSent> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Chat.Send", xw_gateway::MethodKind::Unary);
    pub const STOP: xw_gateway::binding::Method<proto_mobile_rs::xiaowei::mobile::ChatStop, ()> =
        xw_gateway::binding::Method::new("xiaowei.mobile.Chat.Stop", xw_gateway::MethodKind::Unary);
}
