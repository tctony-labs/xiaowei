use std::sync::Arc;

use chrono::{DateTime, Local, SecondsFormat, Utc};
use xw_agent_runtime::tools::ToolOutput;
use xw_agent_types::{AgentMessage, ContentBlock, ToolDeclaration};

use crate::{AgentTool, RecoveryPolicy, ToolContext, ToolError, ToolFuture, ToolRegistration};

const UTC_ID: &str = "builtin.current_time";
const LOCAL_ID: &str = "builtin.local_time";

#[derive(Clone, Copy)]
enum CurrentTime {
    Local,
    Utc,
}

impl CurrentTime {
    fn format(self, instant: DateTime<Utc>) -> String {
        let utc = instant.to_rfc3339_opts(SecondsFormat::Secs, true);
        match self {
            Self::Utc => format!("{utc} (UTC, user time zone unknown)"),
            Self::Local => {
                let local = instant
                    .with_timezone(&Local)
                    .to_rfc3339_opts(SecondsFormat::Secs, false);
                format!("{local} (user local), {utc} (UTC)")
            }
        }
    }
}

impl ToolRegistration {
    pub fn current_time() -> Self {
        Self::new(UTC_ID, Arc::new(CurrentTime::Utc)).deferred()
    }

    pub fn local_time() -> Self {
        Self::new(LOCAL_ID, Arc::new(CurrentTime::Local)).deferred()
    }
}

impl AgentTool for CurrentTime {
    fn declaration(&self) -> ToolDeclaration {
        ToolDeclaration {
            name: "CurrentTime".into(),
            description: "Get the current UTC date and time. 查询当前时间、日期、现在几点。".into(),
            parameters_json: r#"{"type":"object","properties":{},"additionalProperties":false}"#
                .into(),
            constrained_sampling_json: None,
        }
    }

    fn recovery_policy(&self) -> RecoveryPolicy {
        RecoveryPolicy::CancelPending
    }

    fn execute<'a>(&'a self, args: &'a str, _: &'a dyn ToolContext) -> ToolFuture<'a, ToolOutput> {
        Box::pin(async move {
            let input = serde_json::from_str(args);
            if !matches!(input, Ok(serde_json::Value::Object(map)) if map.is_empty()) {
                return Err(ToolError::Failed("CurrentTime 不接受参数".into()));
            }
            Ok(ToolOutput {
                text: self.format(Utc::now()),
                metadata_json: None,
            })
        })
    }
}

// Reuse the original timestamp on replay. Never mutate the UI, journal or system prefix.
pub(crate) fn remind(tools: &[ToolRegistration], messages: &mut [AgentMessage]) {
    let Some(clock) = tools.iter().find_map(|tool| match tool.id.as_str() {
        LOCAL_ID => Some(CurrentTime::Local),
        UTC_ID => Some(CurrentTime::Utc),
        _ => None,
    }) else {
        return;
    };
    for message in messages {
        if let AgentMessage::User(user) = message
            && let Some(time) = DateTime::from_timestamp_millis(user.timestamp_ms)
        {
            let timestamp = clock.format(time);
            user.content.push(ContentBlock::Text {
                text: format!("\n<system-reminder>Message sent at {timestamp}.</system-reminder>"),
                signature: None,
            });
        }
    }
}
