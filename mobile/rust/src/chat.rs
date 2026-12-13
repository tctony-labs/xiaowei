use futures_util::{Stream, StreamExt};
use prost::Message;
use proto_mobile_rs::xiaowei::mobile::{
    ChatInput, ChatSent, ChatStatus, ChatStop, ChatTurn, ChatUpdate,
};
use proto_server_rs::xiaowei::server::{
    ConversationRun, ConversationStatus, ConversationUpdate, ObserveResponse, SendRequest,
    SendResponse, StopRequest, StopResponse, conversation_item::Content,
    conversation_update::Update,
};
use uuid::Uuid;
use xiaowei_mobile::{MobileClient, MobileError};
use xw_gateway::{ErrorCode, GatewayError};

type Result<T> = std::result::Result<T, GatewayError>;

fn invalid() -> GatewayError {
    GatewayError::new(ErrorCode::HandlerError, "无效的对话响应")
}

fn unavailable(error: MobileError) -> GatewayError {
    log::debug!("Chat request unavailable: {error}");
    GatewayError::new(ErrorCode::OwnerUnavailable, "对话服务暂不可用")
}

fn result<T>(code: i32, data: Option<T>) -> Result<T> {
    if code != 0 {
        log::warn!("Chat request rejected code={code}");
        return Err(GatewayError::new(ErrorCode::HandlerError, "对话请求未完成"));
    }
    data.ok_or_else(invalid)
}

pub async fn send(client: &MobileClient, input: ChatInput) -> Result<ChatSent> {
    let request = SendRequest {
        session_id: input.session_id,
        input_id: Uuid::now_v7().to_string(),
        text: input.text,
    };
    let bytes = client
        .invoke_connected("xiaowei.server.Assistant.Send", &request.encode_to_vec())
        .await
        .map_err(unavailable)?;
    let response = SendResponse::decode(bytes.as_slice()).map_err(|_| invalid())?;
    let receipt = result(response.code, response.data)?;
    if receipt.input_id != request.input_id || receipt.run_id.is_empty() {
        return Err(invalid());
    }
    Ok(ChatSent {
        run_id: receipt.run_id,
    })
}

pub async fn stop(client: &MobileClient, input: ChatStop) -> Result<()> {
    let request = StopRequest {
        session_id: input.session_id,
        run_id: input.run_id,
    };
    let bytes = client
        .invoke_connected("xiaowei.server.Assistant.Stop", &request.encode_to_vec())
        .await
        .map_err(unavailable)?;
    let response = StopResponse::decode(bytes.as_slice()).map_err(|_| invalid())?;
    result(response.code, response.data)?;
    Ok(())
}

pub async fn observe(
    client: &MobileClient,
) -> Result<impl Stream<Item = Result<ChatUpdate>> + Send + use<>> {
    let updates = client
        .stream("xiaowei.server.Assistant.Observe", &[])
        .await
        .map_err(unavailable)?;
    let mut conversation = Conversation::default();
    Ok(updates.map(move |bytes| {
        let bytes = bytes.map_err(unavailable)?;
        let response = ObserveResponse::decode(bytes.as_slice()).map_err(|_| invalid())?;
        conversation.apply(result(response.code, response.data)?)
    }))
}

// Only the running turn needs item-level state. Completed turns live in the UI.
#[derive(Default)]
struct Conversation {
    session: Option<String>,
    active: Option<ConversationRun>,
}

impl Conversation {
    fn apply(&mut self, update: ConversationUpdate) -> Result<ChatUpdate> {
        let session_id = update.session_id;
        let update = update.update.ok_or_else(invalid)?;
        let snapshot = matches!(update, Update::Snapshot(_));
        if session_id.is_empty() || (!snapshot && self.session.as_ref() != Some(&session_id)) {
            return Err(invalid());
        }

        let turns = match update {
            Update::Snapshot(history) => {
                self.session = Some(session_id.clone());
                self.active = None;
                history
                    .runs
                    .into_iter()
                    .map(|run| self.replace(run))
                    .collect::<Result<_>>()?
            }
            Update::Run(run) => vec![self.replace(run)?],
            Update::Item(item) => {
                let run = self.running(&item.run_id)?;
                if let Some(previous) = run.items.iter_mut().find(|it| it.item_id == item.item_id) {
                    *previous = item;
                } else {
                    run.items.push(item);
                }
                vec![turn(run)?]
            }
            Update::Delta(delta) => {
                let run = self.running(&delta.run_id)?;
                let content = run
                    .items
                    .iter_mut()
                    .find(|it| it.item_id == delta.item_id)
                    .and_then(|it| it.content.as_mut());
                let Some(Content::AssistantText(text)) = content else {
                    return Err(invalid());
                };
                text.push_str(&delta.text);
                vec![turn(run)?]
            }
        };
        Ok(ChatUpdate {
            session_id,
            snapshot,
            turns,
        })
    }

    fn replace(&mut self, run: ConversationRun) -> Result<ChatTurn> {
        let view = turn(&run)?;
        if run.status() == ConversationStatus::InProgress {
            self.active = Some(run);
        } else if self
            .active
            .as_ref()
            .is_some_and(|active| active.run_id == run.run_id)
        {
            self.active = None;
        }
        Ok(view)
    }

    fn running(&mut self, id: &str) -> Result<&mut ConversationRun> {
        self.active
            .as_mut()
            .filter(|run| run.run_id == id)
            .ok_or_else(invalid)
    }
}

fn turn(run: &ConversationRun) -> Result<ChatTurn> {
    if run.run_id.is_empty() {
        return Err(invalid());
    }
    let status = match run.status() {
        ConversationStatus::InProgress => ChatStatus::Running,
        ConversationStatus::Completed => ChatStatus::Done,
        ConversationStatus::Failed => ChatStatus::Failed,
        ConversationStatus::Interrupted => ChatStatus::Stopped,
        ConversationStatus::Unspecified => return Err(invalid()),
    };
    let mut view = ChatTurn {
        run_id: run.run_id.clone(),
        status: status.into(),
        ..Default::default()
    };
    for item in &run.items {
        match item.content.as_ref().ok_or_else(invalid)? {
            Content::UserText(text) => view.user.push_str(text),
            Content::AssistantText(text) => view.reply.push_str(text),
        }
    }
    Ok(view)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proto_server_rs::xiaowei::server::{
        ConversationDelta, ConversationItem, ConversationSnapshot,
    };

    fn update(value: Update) -> ConversationUpdate {
        ConversationUpdate {
            session_id: "session".into(),
            update: Some(value),
        }
    }

    fn item(text: &str) -> ConversationItem {
        ConversationItem {
            run_id: "run".into(),
            item_id: "output".into(),
            content: Some(Content::AssistantText(text.into())),
        }
    }

    #[test]
    fn a_resumed_turn_appends_deltas_but_replaces_completed_items_and_snapshots() {
        let mut run = ConversationRun {
            run_id: "run".into(),
            status: ConversationStatus::InProgress.into(),
            items: vec![item("一")],
            ..Default::default()
        };
        let mut view = Conversation::default();
        let snapshot = update(Update::Snapshot(ConversationSnapshot {
            runs: vec![run.clone()],
        }));
        let delta = update(Update::Delta(ConversationDelta {
            run_id: "run".into(),
            item_id: "output".into(),
            text: "二".into(),
        }));
        assert!(view.apply(delta.clone()).is_err());
        let start = view.apply(snapshot.clone()).unwrap();
        assert!(start.snapshot);
        assert_eq!(start.turns[0].reply, "一");
        let changed = view.apply(delta.clone()).unwrap();
        assert!(!changed.snapshot);
        assert_eq!(changed.turns[0].reply, "一二");
        let replaced = view.apply(update(Update::Item(item("一二三")))).unwrap();
        assert_eq!(replaced.turns[0].reply, "一二三");

        run.status = ConversationStatus::Interrupted.into();
        run.items = vec![item("一二三")];
        let done = view.apply(update(Update::Run(run))).unwrap();
        assert_eq!(done.turns[0].status(), ChatStatus::Stopped);
        assert_eq!(done.turns[0].reply, "一二三");
        assert!(view.apply(delta.clone()).is_err());
        view.apply(snapshot).unwrap();
        let empty = view
            .apply(update(Update::Snapshot(Default::default())))
            .unwrap();
        assert!(empty.snapshot && empty.turns.is_empty());
        assert!(view.apply(delta).is_err());
    }
}
