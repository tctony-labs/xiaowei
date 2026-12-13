//! Llm client shared by Agent hosts. Each host supplies its own Gateway client.
#[allow(dead_code)]
mod gateway_binding;
mod generation;
pub mod message_codec;

pub use gateway_binding::xiaowei_llm_llm_service::{GENERATE, GET_MODEL_INFO};
pub use generation::{generate, get_model_info};
