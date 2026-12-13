use std::str::FromStr;

use xw_agent_types::SessionId;

use crate::{AgentError, PermissionMode, protocol::*};

pub(crate) const MAX_SESSIONS: usize = 16;
pub(crate) const MAX_CREATIONS: usize = 1024;

pub(crate) fn parse_id<T: FromStr>(value: &str, field: &'static str) -> Result<T, AgentError> {
    value
        .parse()
        .map_err(|_| AgentError::InvalidArgument(field))
}

pub(crate) struct Session {
    pub background: std::sync::Arc<xw_agent_runtime::tools::bash::BackgroundShells>,
    pub tools: Vec<crate::ToolRegistration>,
    pub tool_source: Option<std::sync::Arc<dyn crate::DeferredToolSource>>,
    pub dynamic_tools: Vec<crate::ToolRegistration>,
    pub tool_context: Option<xw_agent_types::SystemContext>,
    pub permission_mode: PermissionMode,
    pub skills: xw_agent_runtime::tools::skill::SkillSnapshot,
    pub commands: xw_agent_runtime::tools::command::CommandSnapshot,
    pub resource_cache:
        std::sync::Arc<std::sync::Mutex<xw_agent_runtime::resources::ResourceCache>>,
    pub indexed: bool,
    pub frozen: bool,
    pub index_dirty: bool,
    pub view: AgentSession,
    pub model_info: Option<xw_agent_types::ModelInfo>,
    pub model_query: u64,
    pub journal: Option<xw_agent_rollout::Journal>,
    pub display_history: Option<crate::history::DisplayHistory>,
    pub meta: Option<xw_agent_types::SessionMeta>,
    pub failed_run: Option<xw_agent_types::RunId>,
    pub deletion_announced: bool,
    pub history: Vec<xw_agent_types::AgentMessage>,
    pub summary_index: Option<usize>,
    pub granted_paths: Vec<xw_agent_types::PermissionTarget>,
    pub interactions: std::collections::BTreeMap<
        xw_agent_types::InteractionId,
        crate::interactive::InteractionRecord,
    >,
    pub requests: std::collections::BTreeMap<xw_agent_types::InputId, StartRunRequest>,
    pub referenced_attachments: std::collections::HashSet<xw_agent_types::AttachmentId>,
    pub queue: Vec<crate::queue::PendingInput>,
    pub dispatching: Option<xw_agent_types::InputId>,
    pub dispatch_manual: bool,
    pub active: Option<ActiveRun>,
    pub title_tasks: std::collections::BTreeMap<xw_agent_types::GenId, TitleTask>,
    pub current_title_task: Option<xw_agent_types::GenId>,
    pub last_unjournaled_title: Option<xw_agent_types::TitleGenerated>,
}

impl Session {
    pub fn new(id: SessionId, created_at_ms: i64, config: AgentModelConfig) -> Self {
        Self {
            background: Default::default(),
            tools: Vec::new(),
            tool_source: None,
            dynamic_tools: Vec::new(),
            tool_context: None,
            permission_mode: PermissionMode::default(),
            skills: Default::default(),
            commands: Default::default(),
            resource_cache: Default::default(),
            indexed: false,
            frozen: false,
            index_dirty: false,
            journal: None,
            display_history: None,
            meta: None,
            failed_run: None,
            model_info: None,
            model_query: 0,
            view: AgentSession {
                session_id: id.to_string(),
                config: Some(config),
                status: AgentSessionStatus::Idle.into(),
                metadata_revision: 1,
                created_at_ms,
                updated_at_ms: created_at_ms,
                archive_revision: 1,
                runs: Vec::new(),
                title: String::new(),
                auto_title_enabled: true,
                title_model_ref: String::new(),
                ..Default::default()
            },
            title_tasks: Default::default(),
            current_title_task: None,
            last_unjournaled_title: None,
            deletion_announced: false,
            history: Vec::new(),
            summary_index: None,
            granted_paths: Vec::new(),
            interactions: Default::default(),
            requests: Default::default(),
            referenced_attachments: Default::default(),
            queue: Vec::new(),
            dispatching: None,
            dispatch_manual: false,
            active: None,
        }
    }

    pub fn deleted(&self) -> bool {
        self.view.status == i32::from(AgentSessionStatus::Deleted)
    }

    pub fn available(&self) -> Result<(), AgentError> {
        if self.frozen || self.view.archived {
            return Err(AgentError::SessionUnavailable);
        }
        Ok(())
    }

    pub fn delete(&mut self) {
        self.cancel_titles();
        self.view.status = AgentSessionStatus::Deleted.into();
    }

    pub fn cancel_titles(&mut self) {
        for task in self.title_tasks.values() {
            task.cancellation.cancel();
        }
        self.current_title_task = None;
    }
}

pub(crate) struct TitleTask {
    pub cancellation: crate::CancellationToken,
    pub done: crate::CancellationToken,
}

pub(crate) struct ActiveRun {
    pub run_id: xw_agent_types::RunId,
    pub image_input: bool,
    pub permission_mode: PermissionMode,
    pub cancellation: crate::CancellationToken,
    pub done: crate::CancellationToken,
    pub committed: bool,
    pub first_inputs: Vec<xw_agent_types::InputId>,
}
