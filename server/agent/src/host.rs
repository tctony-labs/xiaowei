use xw_agent::{
    AgentHost, AuxiliaryModelError, AuxiliaryModelRefFuture, CancellationToken, GenerationFuture,
    GenerationRequest, ModelInfoError, ModelInfoFuture,
};
use xw_gateway::{CallContext, Client};

pub struct Host {
    metadata: Client,
    generation: Client,
}

impl Host {
    pub fn new(client: &Client) -> Self {
        // Model calls outlive the RPC that accepted the run. Retain only Llm access.
        let metadata = CallContext::restricted(
            "server-agent",
            vec![xw_agent_llm::GET_MODEL_INFO.name.into()],
            vec![],
        );
        let generation = CallContext::restricted(
            "server-agent",
            vec![xw_agent_llm::GENERATE.route().name],
            vec![],
        )
        .with_reference(client.context().reference().to_vec());
        Self {
            metadata: client.registry().client(metadata),
            generation: client.registry().client(generation),
        }
    }
}

impl AgentHost for Host {
    fn get_model_info(&self, model_ref: String) -> ModelInfoFuture {
        let client = self.metadata.clone();
        Box::pin(async move { xw_agent_llm::get_model_info(&client, model_ref).await })
    }

    fn auto_title_enabled(&self) -> bool {
        false
    }

    fn get_auxiliary_model_ref(&self) -> AuxiliaryModelRefFuture {
        let info = self.get_model_info("auxiliary".into());
        Box::pin(async move {
            match info.await {
                Ok(model) => Ok(Some(model.model_ref)),
                Err(ModelInfoError::NotFound) => Ok(None),
                Err(_) => Err(AuxiliaryModelError::Unavailable),
            }
        })
    }

    fn generate(
        &self,
        request: GenerationRequest,
        cancellation: CancellationToken,
    ) -> GenerationFuture {
        let client = self.generation.clone();
        Box::pin(async move { xw_agent_llm::generate(&client, request, cancellation).await })
    }
}
