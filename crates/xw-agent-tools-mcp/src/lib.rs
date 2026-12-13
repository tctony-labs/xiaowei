//! Host-scoped MCP clients. This library never reads or persists configuration.
mod client;
mod config;
mod manager;
mod tool;

pub use config::ServerConfig;
pub use manager::{Manager, Status};
