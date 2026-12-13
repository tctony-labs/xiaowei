use xw_agent::{
    AgentHost, AuxiliaryModelRefFuture, CancellationToken, GenerationFuture, GenerationRequest,
    ModelInfoFuture,
};
use xw_gateway::{CallContext, Client};

pub struct Host(Client);

impl Host {
    pub fn new(client: &Client) -> Self {
        // Model calls outlive the RPC that accepted the run. Retain only Llm access.
        let permissions = CallContext::restricted(
            "server-agent",
            vec![
                xw_agent_llm::GET_MODEL_INFO.name.into(),
                xw_agent_llm::GENERATE.route().name,
            ],
            vec![],
        );
        Self(client.registry().client(permissions))
    }
}

impl AgentHost for Host {
    fn get_model_info(&self, model_ref: String) -> ModelInfoFuture {
        let client = self.0.clone();
        Box::pin(async move { xw_agent_llm::get_model_info(&client, model_ref).await })
    }

    fn get_auxiliary_model_ref(&self) -> AuxiliaryModelRefFuture {
        Box::pin(async { Ok(None) })
    }

    fn generate(
        &self,
        request: GenerationRequest,
        cancellation: CancellationToken,
    ) -> GenerationFuture {
        let client = self.0.clone();
        Box::pin(async move { xw_agent_llm::generate(&client, request, cancellation).await })
    }
}
