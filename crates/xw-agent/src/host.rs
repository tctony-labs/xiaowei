use std::{future::Future, pin::Pin, sync::Arc};

use crate::{CancellationToken, GenerationError, GenerationFuture, GenerationRequest};
use xw_agent_types::{AgentMessage, AuxiliaryModelError, ContentBlock, ModelInfo, ModelInfoError};

pub type ModelInfoFuture = Pin<Box<dyn Future<Output = Result<ModelInfo, ModelInfoError>> + Send>>;
pub type AuxiliaryModelRefFuture =
    Pin<Box<dyn Future<Output = Result<Option<String>, AuxiliaryModelError>> + Send>>;

/// Host-owned capabilities; no provider, settings or transport ownership crosses this interface.
pub trait AgentHost: Send + Sync {
    fn generate(
        &self,
        request: GenerationRequest,
        cancellation: CancellationToken,
    ) -> GenerationFuture;
    fn get_model_info(&self, model_ref: String) -> ModelInfoFuture;
    fn get_auxiliary_model_ref(&self) -> AuxiliaryModelRefFuture;

    /// Hosts without a session list can opt out of background title requests.
    fn auto_title_enabled(&self) -> bool {
        true
    }
}

pub(crate) struct HostGeneration(
    pub Arc<dyn AgentHost>,
    pub Option<Arc<crate::attachments::AttachmentStore>>,
);

impl xw_agent_runtime::LlmGeneration for HostGeneration {
    fn generate(
        &self,
        mut request: GenerationRequest,
        cancellation: CancellationToken,
    ) -> GenerationFuture {
        let Some(attachments) = self.1.clone().filter(|_| {
            request.messages.iter().any(|message| {
                matches!(message, AgentMessage::User(user) if user.content.iter().any(|block| {
                    matches!(block, ContentBlock::Attachment(_))
                }))
            })
        }) else {
            return self.0.generate(request, cancellation);
        };
        let host = self.0.clone();
        Box::pin(async move {
            let request = tokio::task::spawn_blocking(move || {
                attachments
                    .prepare_messages(request.session_id, &mut request.messages)
                    .map_err(|error| {
                        log::warn!(
                            "Agent attachment load failed session={}: {error}",
                            request.session_id
                        );
                        GenerationError::Failed("附件读取失败，请重新添加附件。".into())
                    })?;
                Ok(request)
            })
            .await
            .map_err(|_| GenerationError::Unavailable)??;
            host.generate(request, cancellation).await
        })
    }
}
