use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

use prost::Message;
use xw_agent_runtime::tools::skill;
use xw_agent_types::{ClientRequestId, RunId, SessionId};

use crate::{
    AgentError, AgentHost, EventSubscription, LlmGeneration, PermissionMode,
    events::Observer,
    input,
    protocol::*,
    session::{MAX_CREATIONS, MAX_SESSIONS, Session, parse_id},
};

const MAX_OBSERVERS: usize = 64;

pub(crate) struct State {
    pub(crate) tools: Vec<crate::ToolRegistration>,
    pub(crate) closed: bool,
    pub(crate) sessions: BTreeMap<SessionId, Session>,
    pub(crate) creations: BTreeMap<ClientRequestId, SessionCreation>,
    pub(crate) observers: Vec<Weak<Observer>>,
    pub(crate) viewers: BTreeMap<SessionId, Vec<Weak<()>>>,
    pub(crate) interaction_instance: String,
    pub(crate) interaction_observers: Vec<Arc<crate::interaction_delivery::DeliveryObserver>>,
}

#[derive(Clone)]
pub(crate) struct SessionCreation {
    pub(crate) session_id: SessionId,
    pub(crate) config: AgentModelConfig,
    pub(crate) cwd: Option<String>,
    pub(crate) permission_mode: PermissionMode,
}

/// Owns memory state and public protocol methods, without a transport registry.
pub struct AgentService {
    pub(crate) generation: Arc<dyn LlmGeneration>,
    pub(crate) host: Arc<dyn AgentHost>,
    pub(crate) attachments: Arc<crate::attachments::AttachmentStore>,
    pub(crate) index: Option<Arc<crate::index::IndexAccess>>,
    pub(crate) rollout: Option<xw_agent_rollout::RolloutStore>,
    pub(crate) builtin_skills: skill::SkillSnapshot,
    pub(crate) state: Arc<Mutex<State>>,
    pub(crate) maintenance: Mutex<Option<crate::retention::MaintenanceTask>>,
    pub(crate) owner: bool,
}

impl AgentService {
    pub fn new(host: Arc<dyn AgentHost>) -> Self {
        Self::with_storage(host, None)
    }

    pub(crate) fn with_storage(host: Arc<dyn AgentHost>, root: Option<PathBuf>) -> Self {
        let attachments = Arc::new(crate::attachments::AttachmentStore::new(root.clone()));
        Self {
            generation: Arc::new(crate::host::HostGeneration(
                host.clone(),
                Some(attachments.clone()),
            )),
            host,
            attachments,
            index: None,
            rollout: root.map(xw_agent_rollout::RolloutStore::new),
            builtin_skills: skill::SkillSnapshot::new(),
            state: Arc::new(Mutex::new(State {
                tools: Vec::new(),
                closed: false,
                sessions: BTreeMap::new(),
                creations: BTreeMap::new(),
                observers: Vec::new(),
                viewers: BTreeMap::new(),
                interaction_instance: uuid::Uuid::now_v7().to_string(),
                interaction_observers: Vec::new(),
            })),
            maintenance: Mutex::new(None),
            owner: true,
        }
    }

    pub(crate) fn dispatch_handle(&self) -> Self {
        Self {
            generation: self.generation.clone(),
            host: self.host.clone(),
            attachments: self.attachments.clone(),
            index: self.index.clone(),
            rollout: self
                .rollout
                .as_ref()
                .map(|store| xw_agent_rollout::RolloutStore::new(store.root())),
            builtin_skills: self.builtin_skills.clone(),
            state: self.state.clone(),
            maintenance: Mutex::new(None),
            owner: false,
        }
    }

    pub fn register_builtin_skill(
        &mut self,
        content: &str,
        directory: &Path,
    ) -> Result<(), &'static str> {
        let entry = skill::parse(content, directory)?;
        self.builtin_skills.insert(entry.name.clone(), entry);
        Ok(())
    }

    /// Replaces the default registrations for subsequently created/loaded sessions.
    pub fn set_tools(&self, tools: Vec<crate::ToolRegistration>) -> Result<(), AgentError> {
        crate::tool_registry::validate(&tools)?;
        self.state()?.tools = tools;
        Ok(())
    }

    /// Bind an independent catalog to a loaded session. Refresh at generation boundaries.
    pub fn set_session_tool_source(
        &self,
        id: SessionId,
        source: Option<Arc<dyn crate::DeferredToolSource>>,
    ) -> Result<(), AgentError> {
        let mut state = self.state()?;
        let session = state
            .sessions
            .get_mut(&id)
            .ok_or(AgentError::NotFound("session"))?;
        session.tool_source = source;
        Ok(())
    }

    pub fn update_tool(
        &self,
        id: impl Into<String>,
        tool: Arc<dyn xw_agent_runtime::tools::AgentTool>,
    ) -> Result<(), AgentError> {
        let registration = crate::ToolRegistration::new(id, tool);
        let mut state = self.state()?;
        let mut tools = state.tools.clone();
        if let Some(slot) = tools.iter_mut().find(|tool| tool.id == registration.id) {
            *slot = registration;
        } else {
            tools.push(registration);
        }
        crate::tool_registry::validate(&tools)?;
        state.tools = tools;
        Ok(())
    }

    pub(crate) fn state(&self) -> Result<MutexGuard<'_, State>, AgentError> {
        let state = self.state.lock().map_err(|_| AgentError::Internal)?;
        if state.closed {
            return Err(AgentError::Closed);
        }
        Ok(state)
    }

    pub(crate) fn subscribe_loaded(
        &self,
        request: SubscribeSessionRequest,
    ) -> Result<EventSubscription, AgentError> {
        let id: SessionId = parse_id(&request.session_id, "session_id")?;
        let mut state = self.state()?;
        let session = state
            .sessions
            .get(&id)
            .filter(|session| !session.deleted())
            .ok_or(AgentError::NotFound("session"))?;
        let emitted_at_ms = now_ms()?;
        let session =
            session.history_page(true, "", crate::history::SessionFrame::Ready(emitted_at_ms))?;
        state.observers.retain(|observer| {
            observer
                .upgrade()
                .is_some_and(|observer| !observer.is_closed())
        });
        if state.observers.len() >= MAX_OBSERVERS {
            return Err(AgentError::ResourceExhausted("observers"));
        }
        let initial = AgentEvent {
            emitted_at_ms,
            payload: Some(agent_event::Payload::SubscriptionReady(SubscriptionReady {
                session: Some(session),
            })),
        };
        let observer = Arc::new(Observer::new(request.session_id));
        observer.initialize(initial)?;
        state.observers.push(Arc::downgrade(&observer));
        drop(state);
        self.refresh_model_info(id);
        Ok(EventSubscription { observer })
    }

    pub(crate) async fn create_loaded_with_source(
        &self,
        request: CreateSessionRequest,
        source: crate::InputSource,
        permission_mode: PermissionMode,
    ) -> Result<CreateSessionResponse, AgentError> {
        if source.principal_id.trim().is_empty() {
            return Err(AgentError::InvalidArgument("source.principal_id"));
        }
        let request_id: ClientRequestId =
            parse_id(&request.client_request_id, "client_request_id")?;
        let config = request
            .config
            .ok_or(AgentError::InvalidArgument("config"))?;
        input::validate_config(&config)?;
        let info = self.host.get_model_info(config.model_ref.clone()).await;
        let mut state = self.state()?;
        if let Some(creation) = state.creations.get(&request_id) {
            let session = &state.sessions[&creation.session_id];
            if creation.config != config
                || creation.cwd != request.cwd
                || creation.permission_mode != permission_mode
            {
                return Err(AgentError::Conflict("creation config"));
            }
            return Ok(CreateSessionResponse {
                session: Some(session.view.clone()),
            });
        }
        if self.index.is_none() && state.creations.len() >= MAX_CREATIONS {
            return Err(AgentError::ResourceExhausted("session creation identities"));
        }
        if self.index.is_none()
            && state
                .sessions
                .values()
                .filter(|session| !session.deleted())
                .count()
                >= MAX_SESSIONS
        {
            return Err(AgentError::ResourceExhausted("sessions"));
        }

        let created_at_ms = now_ms()?;
        let id = SessionId::new();
        let mut session = Session::new(id, created_at_ms, config.clone());
        session.view.auto_title_enabled = self.host.auto_title_enabled();
        session.permission_mode = permission_mode;
        session.view.cwd = crate::workspace::explicit(request.cwd.as_deref())?;
        if session.view.cwd.is_none()
            && let Some(store) = &self.rollout
        {
            session.view.cwd = Some(crate::workspace::prepare(store.root(), id)?);
        }
        crate::tool_registry::bind(&mut session, &state.tools)?;
        crate::model::apply_info(&mut session, &config.model_ref, info);
        session.indexed = self.index.is_some();
        if let Some(store) = &self.rollout {
            let meta = crate::persistence::initial_meta(&session);
            let mut journal = store
                .create_with_cwd(id, created_at_ms, meta.clone(), session.view.cwd.clone())
                .map_err(|error| {
                    if request.cwd.is_none() {
                        let path = crate::workspace::owned_path(store.root(), id);
                        if let Err(cleanup) = std::fs::remove_dir(&path) {
                            log::error!("Agent workspace cleanup failed session={id}: {cleanup}");
                        }
                    }
                    crate::persistence::storage_error(error)
                })?;
            if let Err(error) = journal.set_permission_mode(permission_mode) {
                drop(journal);
                if let Err(cleanup) = store.delete_registered(id, created_at_ms) {
                    log::error!("Agent failed creation cleanup session={id} error={cleanup}");
                }
                return Err(crate::persistence::storage_error(error));
            }
            session.meta = Some(meta);
            session.journal = Some(journal);
        }
        let response = CreateSessionResponse {
            session: Some(session.view.clone()),
        };
        let event = AgentEvent {
            emitted_at_ms: created_at_ms,
            payload: Some(agent_event::Payload::SessionStarted(SessionStarted {
                session: Some(session.view.clone()),
            })),
        };
        state.sessions.insert(id, session);
        state.creations.insert(
            request_id,
            SessionCreation {
                session_id: id,
                config,
                cwd: request.cwd,
                permission_mode,
            },
        );
        if self.index.is_none() {
            Self::publish(&mut state, event);
        }
        log::debug!("Agent session created session={id} permission_mode={permission_mode:?}");
        Ok(response)
    }

    pub(crate) fn list_loaded(
        &self,
        request: ListSessionsRequest,
    ) -> Result<ListSessionsResponse, AgentError> {
        let state = self.state()?;
        let query = request.query.trim().to_lowercase();
        if request.query.trim().len() > 256 {
            return Err(AgentError::InvalidArgument("query"));
        }
        let mut sessions = state
            .sessions
            .values()
            .filter(|session| {
                !session.deleted()
                    && session.view.archived == request.archived
                    && session.view.title.to_lowercase().contains(&query)
            })
            .map(|session| AgentSessionSummary {
                session_id: session.view.session_id.clone(),
                status: session.view.status,
                created_at_ms: session.view.created_at_ms,
                metadata_revision: session.view.metadata_revision,
                title: session.view.title.clone(),
                auto_title_enabled: session.view.auto_title_enabled,
                archived: session.view.archived,
                archive_revision: session.view.archive_revision,
                updated_at_ms: session.view.updated_at_ms,
            })
            .collect::<Vec<_>>();
        sessions.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.session_id.cmp(&a.session_id))
        });
        Ok(ListSessionsResponse {
            sessions,
            continuation: String::new(),
        })
    }

    pub(crate) fn read_loaded(
        &self,
        request: ReadSessionRequest,
    ) -> Result<ReadSessionResponse, AgentError> {
        self.read_loaded_page(&request.session_id, request.include_runs, "")
    }

    pub(crate) fn read_loaded_page(
        &self,
        session_id: &str,
        include_runs: bool,
        continuation: &str,
    ) -> Result<ReadSessionResponse, AgentError> {
        let id: SessionId = parse_id(session_id, "session_id")?;
        let state = self.state()?;
        let session = state
            .sessions
            .get(&id)
            .filter(|session| !session.deleted())
            .map(|session| {
                session.history_page(
                    include_runs,
                    continuation,
                    crate::history::SessionFrame::Read,
                )
            })
            .transpose()?;
        let response = ReadSessionResponse {
            found: session.is_some(),
            session,
        };
        if response.encoded_len() > crate::history::PAGE_BYTES {
            return Err(AgentError::ResourceExhausted("session snapshot"));
        }
        Ok(response)
    }

    pub(crate) async fn delete_loaded(
        &self,
        request: DeleteSessionTarget,
    ) -> Result<bool, AgentError> {
        let id: SessionId = parse_id(&request.session_id, "session_id")?;
        if request.expected_metadata_revision == 0 {
            return Err(AgentError::InvalidArgument("expected_metadata_revision"));
        }
        let done = {
            let mut state = self.state()?;
            let Some(session) = state.sessions.get_mut(&id) else {
                return Ok(false);
            };
            if let Some(expected) = request.expected_archive_revision {
                if !session.view.archived {
                    return Err(AgentError::Conflict("session not archived"));
                }
                if expected != session.view.archive_revision {
                    return Err(AgentError::Conflict("archive revision"));
                }
            }
            if request.expected_metadata_revision != session.view.metadata_revision {
                return Err(AgentError::Conflict("metadata revision"));
            }
            session.delete();
            let mut done = session
                .title_tasks
                .values()
                .map(|task| task.done.clone())
                .collect::<Vec<_>>();
            if let Some(a) = &session.active {
                a.cancellation.cancel();
                done.push(a.done.clone());
            }
            done.extend(session.background.cancel(None));
            done
        };
        for done in done {
            done.cancelled().await;
        }
        let mut state = self.state()?;
        let session = state
            .sessions
            .get_mut(&id)
            .ok_or(AgentError::NotFound("session"))?;
        if session.deletion_announced {
            return Ok(true);
        }
        if let Some(journal) = &mut session.journal {
            journal
                .delete(now_ms()?)
                .map_err(crate::persistence::storage_error)?;
        }
        self.attachments.remove_temporary_session(id);
        session.journal = None;
        session.display_history = None;
        session.deletion_announced = true;
        session.history.clear();
        session.view.runs.clear();
        session.requests.clear();
        session.referenced_attachments.clear();
        Self::publish(
            &mut state,
            AgentEvent {
                emitted_at_ms: now_ms()?,
                payload: Some(agent_event::Payload::SessionDeleted(SessionDeleted {
                    session_id: id.to_string(),
                })),
            },
        );
        log::debug!("Agent session deleted session={id}");
        Ok(true)
    }

    pub fn interrupt_run(
        &self,
        request: InterruptRunRequest,
    ) -> Result<InterruptRunResponse, AgentError> {
        let id: SessionId = parse_id(&request.session_id, "session_id")?;
        let run_id: RunId = parse_id(&request.run_id, "run_id")?;
        let state = self.state()?;
        let Some(session) = state.sessions.get(&id).filter(|s| !s.deleted()) else {
            return Ok(InterruptRunResponse::default());
        };
        let found = session
            .view
            .runs
            .iter()
            .any(|r| r.run_id == run_id.to_string());
        let active = session
            .active
            .as_ref()
            .filter(|a| a.run_id == run_id && !a.committed);
        if let Some(active) = active {
            active.cancellation.cancel();
        }
        Ok(InterruptRunResponse {
            found,
            cancellation_requested: active.is_some(),
        })
    }

    pub fn cancel_all(&self) {
        self.cancel_maintenance();
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            for session in state.sessions.values_mut() {
                session.cancel_titles();
                if let Some(active) = &session.active {
                    active.cancellation.cancel();
                }
                session.background.cancel(None);
            }
        }
    }

    pub async fn close(&self) -> Result<(), AgentError> {
        self.stop_maintenance().await;
        let done = {
            let mut state = self.state.lock().map_err(|_| AgentError::Internal)?;
            state.closed = true;
            state
                .sessions
                .values_mut()
                .flat_map(|session| {
                    session.cancel_titles();
                    let mut done = session
                        .title_tasks
                        .values()
                        .map(|task| task.done.clone())
                        .collect::<Vec<_>>();
                    if let Some(active) = &session.active {
                        active.cancellation.cancel();
                        done.push(active.done.clone());
                    }
                    done.extend(session.background.cancel(None));
                    done
                })
                .collect::<Vec<_>>()
        };
        for done in done {
            done.cancelled().await;
        }
        if let Some(index) = &self.index {
            let _gate = index.gate.lock().await;
            index.storage.close().await;
        }
        self.close_state()
    }

    fn close_state(&self) -> Result<(), AgentError> {
        let mut state = self.state.lock().map_err(|_| AgentError::Internal)?;
        state.closed = true;
        for session in state.sessions.values_mut() {
            session.cancel_titles();
            if let Some(active) = &session.active {
                active.cancellation.cancel();
            }
            session.background.cancel(None);
        }
        for observer in state
            .observers
            .drain(..)
            .filter_map(|observer| observer.upgrade())
        {
            observer.close();
        }
        state.sessions.clear();
        state.creations.clear();
        state.viewers.clear();
        for observer in state.interaction_observers.drain(..) {
            observer.close();
        }
        log::debug!("Agent service closed");
        Ok(())
    }

    pub(crate) fn publish(state: &mut State, mut event: AgentEvent) {
        let item = match &mut event.payload {
            Some(agent_event::Payload::ItemStarted(value)) => {
                Some((&value.session_id, &value.run_id, &mut value.item))
            }
            Some(agent_event::Payload::ItemCompleted(value)) => {
                Some((&value.session_id, &value.run_id, &mut value.item))
            }
            _ => None,
        };
        if let Some((session_id, run_id, item)) = item {
            *item = item.take().map(|mut item| {
                item.history_index = session_id
                    .parse::<SessionId>()
                    .ok()
                    .and_then(|id| state.sessions.get(&id))
                    .and_then(|session| session.view.runs.last())
                    .filter(|run| run.run_id == *run_id)
                    .and_then(|run| {
                        run.items
                            .iter()
                            .position(|entry| entry.item_id == item.item_id)
                    })
                    .and_then(|index| u32::try_from(index).ok());
                crate::history::preview(item)
            });
        }
        if matches!(
            &event.payload,
            Some(
                agent_event::Payload::InteractionUpdated(_)
                    | agent_event::Payload::SessionDeleted(_)
                    | agent_event::Payload::SessionArchivedUpdated(_)
            )
        ) {
            for observer in &state.interaction_observers {
                observer.wake.notify_one();
            }
        }
        state.observers.retain(|observer| {
            if let Some(observer) = observer.upgrade() {
                observer.publish(event.clone());
                true
            } else {
                false
            }
        });
    }
}

impl Drop for AgentService {
    fn drop(&mut self) {
        if !self.owner {
            return;
        }
        self.cancel_maintenance();
        let _ = self.close_state();
    }
}

pub(crate) fn now_ms() -> Result<i64, AgentError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| AgentError::Internal)?;
    i64::try_from(now.as_millis()).map_err(|_| AgentError::Internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CancellationToken, GenerationFuture, GenerationRequest};
    use futures_util::FutureExt;
    use xw_agent_types::{BlockId, InputId};

    struct NeverGenerate;

    impl AgentHost for NeverGenerate {
        fn get_model_info(&self, _: String) -> crate::ModelInfoFuture {
            Box::pin(async { Err(crate::ModelInfoError::Unavailable) })
        }
        fn get_auxiliary_model_ref(&self) -> crate::AuxiliaryModelRefFuture {
            Box::pin(async { Ok(None) })
        }
        fn generate(&self, _: GenerationRequest, _: CancellationToken) -> GenerationFuture {
            panic!("snapshot tests must not start generation")
        }
    }

    #[tokio::test]
    async fn initial_item_text_and_subsequent_delta_do_not_overlap() {
        let service = AgentService::new(Arc::new(NeverGenerate));
        let session = service
            .create_session(CreateSessionRequest {
                cwd: None,
                title_model_ref: String::new(),
                client_request_id: ClientRequestId::new().to_string(),
                config: Some(AgentModelConfig {
                    model_ref: "test".into(),
                    reasoning: None,
                }),
            })
            .now_or_never()
            .expect("memory operation completes immediately")
            .unwrap()
            .session
            .unwrap();
        let session_id: SessionId = session.session_id.parse().unwrap();
        let run_id = RunId::new().to_string();
        let item_id = BlockId::new().to_string();
        {
            let mut state = service.state().unwrap();
            // Seed a display projection; execution remains disconnected in step 1.
            state
                .sessions
                .get_mut(&session_id)
                .unwrap()
                .view
                .runs
                .push(AgentRun {
                    run_id: run_id.clone(),
                    input_id: InputId::new().to_string(),
                    status: AgentRunStatus::InProgress.into(),
                    items: vec![AgentItem {
                        gen_id: None,
                        item_id: item_id.clone(),
                        content: Some(agent_item::Content::AgentMessage(AgentMessage {
                            text: "before".into(),
                        })),
                        ..Default::default()
                    }],
                    ..Default::default()
                });
        }

        let mut stream = service
            .subscribe_session(SubscribeSessionRequest {
                session_id: session.session_id.clone(),
            })
            .now_or_never()
            .expect("memory operation completes immediately")
            .unwrap();
        {
            let mut state = service.state().unwrap();
            let view = &mut state.sessions.get_mut(&session_id).unwrap().view;
            let Some(agent_item::Content::AgentMessage(message)) =
                &mut view.runs[0].items[0].content
            else {
                unreachable!();
            };
            message.text.push_str("after");
            AgentService::publish(
                &mut state,
                AgentEvent {
                    emitted_at_ms: now_ms().unwrap(),
                    payload: Some(agent_event::Payload::AgentMessageDelta(AgentMessageDelta {
                        session_id: session.session_id,
                        run_id,
                        item_id,
                        delta: "after".into(),
                    })),
                },
            );
        }

        let initial = stream.recv().await.unwrap().unwrap();
        let Some(agent_event::Payload::SubscriptionReady(ready)) = initial.payload else {
            panic!("missing initial snapshot");
        };
        let Some(agent_item::Content::AgentMessage(message)) =
            &ready.session.as_ref().unwrap().runs[0].items[0].content
        else {
            panic!("missing item text");
        };
        assert_eq!(message.text, "before");

        let event = stream.recv().await.unwrap().unwrap();
        let Some(agent_event::Payload::AgentMessageDelta(delta)) = event.payload else {
            panic!("missing following delta");
        };
        assert_eq!(format!("{}{}", message.text, delta.delta), "beforeafter");
    }
}
