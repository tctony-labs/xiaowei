// Generated Gateway bindings. Do not edit.
#[rustfmt::skip]
pub mod xiaowei_llm_llm_service {
    pub const GENERATE: xw_gateway::binding::StreamMethod<proto_llm_rs::xiaowei::llm::GenerateRequest, proto_llm_rs::xiaowei::llm::GenerateEvent> =
        xw_gateway::binding::StreamMethod::new("xiaowei.llm.Llm.Generate");
    pub const SET_MODELS: xw_gateway::binding::Method<proto_llm_rs::xiaowei::llm::SetModelsRequest, ()> =
        xw_gateway::binding::Method::new("xiaowei.llm.Llm.SetModels", xw_gateway::MethodKind::Unary);
    pub const GET_MODEL_INFO: xw_gateway::binding::Method<proto_llm_rs::xiaowei::llm::GetModelInfoRequest, proto_llm_rs::xiaowei::llm::ModelInfo> =
        xw_gateway::binding::Method::new("xiaowei.llm.Llm.GetModelInfo", xw_gateway::MethodKind::Unary);
    pub const MODEL_CATALOG: xw_gateway::binding::StreamMethod<proto_llm_rs::xiaowei::llm::ListModelsRequest, proto_llm_rs::xiaowei::llm::ListModelsResponse> =
        xw_gateway::binding::StreamMethod::new("xiaowei.llm.Llm.ModelCatalog");
}
