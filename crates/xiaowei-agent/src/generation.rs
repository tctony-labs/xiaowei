use std::sync::Mutex;

use xw_agent::{
    AgentHost, AuxiliaryModelError, AuxiliaryModelRefFuture, CancellationToken, GenerationError,
    GenerationFuture, GenerationRequest, ModelInfoError, ModelInfoFuture,
};
use xw_gateway::Client;

#[derive(Default)]
pub(crate) struct GatewayGeneration {
    client: Mutex<Option<Client>>,
}

impl GatewayGeneration {
    pub fn bind(&self, client: Client) {
        *self.client.lock().unwrap() = Some(client);
    }
    pub fn clear(&self) {
        self.client.lock().unwrap().take();
    }
    pub fn ready(&self) -> bool {
        self.client.lock().unwrap().is_some()
    }
}

impl AgentHost for GatewayGeneration {
    fn get_model_info(&self, model_ref: String) -> ModelInfoFuture {
        let client = self.client.lock().unwrap().clone();
        Box::pin(async move {
            let client = client.ok_or(ModelInfoError::Unavailable)?;
            xw_agent_llm::get_model_info(&client, model_ref).await
        })
    }

    fn get_auxiliary_model_ref(&self) -> AuxiliaryModelRefFuture {
        let client = self.client.lock().unwrap().clone();
        Box::pin(async move {
            let client = client.ok_or(AuxiliaryModelError::Unavailable)?;
            let response =
                crate::gateway_binding::xiaowei_llm_model_settings_service::GET_AUXILIARY_MODEL_REF
                    .call(&client, ())
                    .await
                    .map_err(|_| AuxiliaryModelError::Unavailable)?;
            if response
                .model_ref
                .as_ref()
                .is_some_and(|reference| reference.trim().is_empty() || reference.len() > 1024)
            {
                return Err(AuxiliaryModelError::InvalidResponse);
            }
            Ok(response.model_ref)
        })
    }

    fn generate(
        &self,
        request: GenerationRequest,
        cancellation: CancellationToken,
    ) -> GenerationFuture {
        let client = self.client.lock().unwrap().clone();
        Box::pin(async move {
            let client = client.ok_or(GenerationError::Unavailable)?;
            xw_agent_llm::generate(&client, request, cancellation).await
        })
    }
}
