//! Transport-independent Agent App Server with an owned SQLite catalog and authoritative JSONL history.
mod attachments;
mod catalog;
mod compaction;
mod context;
mod context_sync;
mod continuation;
mod error;
mod events;
mod execution;
mod history;
mod host;
mod index;
mod input;
mod interaction_delivery;
mod interactive;
mod model;
mod persistence;
#[cfg(test)]
mod persistence_tests;
mod prompts;
mod queue;
mod recovery;
mod resources;
mod retention;
mod service;
mod session;
mod skills;
mod title;
mod tool_execution;
#[cfg(test)]
mod tool_execution_tests;

pub use error::AgentError;
pub use events::{EventSubscription, SubscriptionError};
pub use interaction_delivery::InteractionSubscription;
pub use proto_agent_rs::xiaowei::agent as protocol;
pub use service::AgentService;
pub use tool_registry::{ToolExposure, ToolRegistration};
pub use xw_agent_runtime::tools::DeferredToolSource;
pub use xw_agent_runtime::tools::{AgentTool, RecoveryPolicy, ToolContext, ToolError, ToolFuture};
pub use xw_agent_runtime::{
    CancellationToken, GenerationError, GenerationEvent, GenerationFuture, GenerationRequest,
    GenerationStream, LlmGeneration,
};
pub use xw_agent_types::{InputSource, PermissionMode, SourceKind};

pub use host::{AgentHost, AuxiliaryModelRefFuture, ModelInfoFuture};
pub use xw_agent_types::{AuxiliaryModelError, ModelInfo, ModelInfoError, ModelSelection};

pub use context::{RebuiltContext, rebuild_context};
pub use context_sync::{plan_system_context_update, sync_system_context};
pub use prompts::build_chat_system_context;
pub use recovery::{RecoveryState, inspect_recovery, settle_interrupted};

pub use retention::SessionViewing;

mod clock;
mod discovery;
mod run_loop;
mod tool_registry;
mod workspace;
