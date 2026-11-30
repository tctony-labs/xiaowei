use std::collections::HashSet;

use xw_agent_types::{
    AgentMessage, AttachmentKind, ContentBlock, InputId, InputSource, MAX_CONTEXT_IMAGE_BYTES,
    MAX_INPUT_TEXT_BYTES, SessionId,
};

use crate::{AgentError, protocol::*, session::parse_id};

pub(crate) fn validate(
    request: &StartRunRequest,
    source: &InputSource,
) -> Result<SessionId, AgentError> {
    let session = parse_id(&request.session_id, "session_id")?;
    let _: InputId = parse_id(&request.input_id, "input_id")?;
    if request.input.is_empty() || request.input.len() > 64 {
        return Err(AgentError::InvalidArgument("input"));
    }
    let mut text_bytes = 0;
    let mut image_bytes = 0;
    let mut attachments = HashSet::new();
    for input in &request.input {
        match &input.content {
            Some(agent_user_input::Content::Text(text)) => {
                bounded_text(text, MAX_INPUT_TEXT_BYTES, "input.text")?;
                text_bytes += text.len();
            }
            Some(agent_user_input::Content::Attachment(attachment)) => {
                let attachment = crate::attachments::decode(attachment)?;
                if !attachments.insert(attachment.attachment_id) {
                    return Err(AgentError::InvalidArgument("duplicate attachment_id"));
                }
                if attachments.len() > 8 {
                    return Err(AgentError::InvalidAttachment("每条消息最多可添加 8 个附件"));
                }
                match attachment.kind {
                    AttachmentKind::Image => image_bytes += attachment.size_bytes as usize,
                    AttachmentKind::File => text_bytes += attachment.size_bytes as usize,
                }
            }
            None => return Err(AgentError::InvalidArgument("input.content")),
        }
    }
    if text_bytes > MAX_INPUT_TEXT_BYTES {
        return Err(if attachments.is_empty() {
            AgentError::InvalidArgument("input.text")
        } else {
            AgentError::InvalidAttachment("文字和文本附件合计最多 64 KiB")
        });
    }
    if image_bytes > MAX_CONTEXT_IMAGE_BYTES {
        return Err(AgentError::InvalidAttachment(
            "每条消息的图片合计最多 8 MiB",
        ));
    }
    if let Some(config) = &request.config {
        validate_config(config)?;
    }
    bounded_text(&source.principal_id, 1024, "source.principal_id")?;
    Ok(session)
}

pub(crate) fn to_blocks(input: &[AgentUserInput]) -> Vec<ContentBlock> {
    input
        .iter()
        .map(|input| match &input.content {
            Some(agent_user_input::Content::Text(text)) => ContentBlock::Text {
                text: text.clone(),
                signature: None,
            },
            Some(agent_user_input::Content::Attachment(attachment)) => ContentBlock::Attachment(
                crate::attachments::decode(attachment).expect("validated attachment"),
            ),
            None => unreachable!("validated input"),
        })
        .collect()
}

pub(crate) fn from_blocks(blocks: &[ContentBlock]) -> Vec<AgentUserInput> {
    blocks
        .iter()
        .filter_map(|block| {
            let content = match block {
                ContentBlock::Text { text, .. } => agent_user_input::Content::Text(text.clone()),
                ContentBlock::Attachment(attachment) => {
                    agent_user_input::Content::Attachment(crate::attachments::encode(attachment))
                }
                _ => return None,
            };
            Some(AgentUserInput {
                content: Some(content),
            })
        })
        .collect()
}

pub(crate) fn has_images(messages: &[AgentMessage]) -> bool {
    messages.iter().any(
        |message| matches!(message, AgentMessage::User(user) if user.content.iter().any(is_image)),
    )
}

pub(crate) fn is_image(block: &ContentBlock) -> bool {
    match block {
        ContentBlock::Image { .. } => true,
        ContentBlock::Attachment(attachment) => attachment.kind == AttachmentKind::Image,
        _ => false,
    }
}

pub(crate) fn validate_config(config: &AgentModelConfig) -> Result<(), AgentError> {
    bounded_text(&config.model_ref, 1024, "config.model_ref")?;
    if let Some(reasoning) = &config.reasoning {
        bounded_text(reasoning, 128, "config.reasoning")?;
    }
    Ok(())
}

fn bounded_text(value: &str, limit: usize, field: &'static str) -> Result<(), AgentError> {
    if value.trim().is_empty() || value.len() > limit {
        return Err(AgentError::InvalidArgument(field));
    }
    Ok(())
}
