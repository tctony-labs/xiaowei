use std::time::Duration;

// Deliberately no Debug or Serialize. Credentials stay on the transport.
#[derive(Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub id: String,
    pub url: String,
    pub bearer_token: Option<String>,
    pub timeout: Duration,
}

impl ServerConfig {
    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        if self.id.is_empty()
            || self.id.len() > 24
            || self.id.contains("__")
            || !self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err("invalid MCP server id");
        }
        let url = reqwest::Url::parse(&self.url).map_err(|_| "invalid MCP endpoint")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err("invalid MCP endpoint");
        }
        if self.timeout.is_zero() {
            return Err("invalid MCP timeout");
        }
        if self
            .bearer_token
            .as_ref()
            .is_some_and(|value| value.is_empty() || !value.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err("invalid MCP credentials");
        }
        Ok(())
    }
}
