use serde::{Deserialize, Serialize};

use crate::AttachmentId;

pub const MAX_CONTEXT_IMAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_INPUT_TEXT_BYTES: usize = 64 * 1024;

/// Model history, distinct from public App Server projections and control messages.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum AgentMessage {
    /// Projection of an independently committed system-context record.
    SystemContext {
        update: crate::SystemContextUpdate,
    },
    User(UserMessage),
    Assistant(AssistantMessage),
    ToolResult(ToolResultMessage),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserMessage {
    pub content: Vec<ContentBlock>,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssistantMessage {
    pub content: Vec<ContentBlock>,
    pub api: String,
    pub provider: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
    pub stop_reason: FinishReason,
    pub timestamp_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_turn: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolResultMessage {
    pub tool_call_id: String,
    pub tool_name: String,
    pub content: Vec<ContentBlock>,
    pub is_error: bool,
    pub timestamp_ms: i64,
    /// Original JSON spelling is preserved, including whitespace and numeric precision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details_json: Option<String>,
    pub added_tool_names: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ContentBlock {
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    Image {
        mime_type: String,
        data: Vec<u8>,
    },
    Attachment(Attachment),
    Thinking {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
        redacted: bool,
    },
    ToolCall {
        id: String,
        name: String,
        /// Absent while a streamed tool call is incomplete; complete calls hold a JSON object.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments_json: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thought_signature: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        namespace: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attachment {
    pub attachment_id: AttachmentId,
    pub kind: AttachmentKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    pub size_bytes: u32,
}

impl Attachment {
    pub fn valid(&self) -> bool {
        if self.name.trim().is_empty()
            || self.name.len() > 240
            || matches!(self.name.as_str(), "." | "..")
            || self.name.contains(['/', '\\'])
            || self.name.chars().any(char::is_control)
        {
            return false;
        }
        match self.kind {
            AttachmentKind::Image => {
                (1..=4 * 1024 * 1024).contains(&self.size_bytes)
                    && matches!(
                        self.mime_type.as_deref(),
                        Some("image/png" | "image/jpeg" | "image/webp")
                    )
            }
            AttachmentKind::File => {
                self.size_bytes as usize <= MAX_INPUT_TEXT_BYTES
                    && self.mime_type.as_ref().is_none_or(|mime| {
                        !mime.is_empty() && mime.len() <= 128 && !mime.chars().any(char::is_control)
                    })
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Unspecified,
    Stop,
    Length,
    ToolUse,
    Error,
    Aborted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// Provider total; never recomputed from the other categories.
    pub total: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_1h: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<UsageCost>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageCost {
    #[serde(with = "cost_value")]
    pub input: f64,
    #[serde(with = "cost_value")]
    pub output: f64,
    #[serde(with = "cost_value")]
    pub cache_read: f64,
    #[serde(with = "cost_value")]
    pub cache_write: f64,
    #[serde(with = "cost_value")]
    pub total: f64,
}

mod cost_value {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        if !value.is_finite() || *value < 0.0 {
            return Err(serde::ser::Error::custom(
                "cost must be finite and nonnegative",
            ));
        }

        serializer.serialize_f64(*value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
        let value = f64::deserialize(deserializer)?;
        if !value.is_finite() || value < 0.0 {
            return Err(serde::de::Error::custom(
                "cost must be finite and nonnegative",
            ));
        }

        Ok(value)
    }
}
