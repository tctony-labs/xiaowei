//! Agent domain types and compact history validation, independent of host transports.

mod context;
mod format;
mod generation;
mod ids;
mod interaction;
mod message;
mod model;
mod rollout;
mod stored_json;
mod system_context;
mod validation;

pub use context::{
    ContextBoundary, GenerationParameters, InputModality, InputMode, InputSource,
    ModelCapabilities, ModelDescriptor, PermissionMode, RunCause, RunContext, RuntimeLimits,
    SourceKind, ToolDeclaration,
};

pub use format::{
    FormatError, HISTORY_VERSION, decode_deletion_marker, decode_entry, decode_entry_fields,
    decode_history, encode_deletion_marker, encode_entry, encode_history,
};

pub use ids::{
    AttachmentId, BlockId, ClientRequestId, EntryId, GenId, IdError, InputId, InteractionId,
    MessageId, MetadataRevision, RunId, Sequence, SessionId, ToolId, TurnId,
};

pub use interaction::{
    InteractionAnswer, InteractionExpireReason, InteractionExpired, InteractionOpened,
    InteractionRequest, InteractionResolved, PermissionTarget,
};

pub use message::{
    AgentMessage, AssistantMessage, Attachment, AttachmentKind, ContentBlock, FinishReason,
    MAX_CONTEXT_IMAGE_BYTES, MAX_INPUT_TEXT_BYTES, TokenUsage, ToolResultMessage, UsageCost,
    UserMessage,
};

pub use system_context::{
    SystemContext, SystemContextDelta, SystemContextUpdate, SystemInstructions,
};

pub use rollout::{
    COMPACTION_SUMMARY_PREFIX, Compacted, CompactionTrigger, ContextBudgetSnapshot, DeletionMarker,
    EntryPayload, GenEnded, GenFirstSseReceived, GenPurpose, GenStarted, GenStatus, InputAccepted,
    InputCancelReason, InputCancelled, InputConsumed, InputEdited, InputRouted, JournalEntry,
    MessageCompleteness, ProviderToolKey, RecordedMessage, RunEnd, RunStarted, RunStatus,
    SafeError, SessionMeta, SessionSummary, TitleGenerated, TitleSource, ToolIntent, ToolOutcome,
    ToolStatus, TurnEnded, TurnStarted, TurnStatus,
};

pub use validation::{
    ValidationCode, ValidationError, same_tool_effect, validate_entry, validate_history,
    validate_model_context,
};

pub use generation::{GenerationError, GenerationEvent, GenerationRequest};
pub use model::{
    AuxiliaryModelError, BudgetSource, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS,
    ModelBudget, ModelInfo, ModelInfoError, ModelSelection,
};
