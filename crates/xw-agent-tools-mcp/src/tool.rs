use rmcp::model::{CallToolResult, Tool};
use serde_json::Value;
use sha2::{Digest, Sha256};
use xw_agent_runtime::{
    CancellationToken,
    tools::{AgentTool, ToolContext, ToolError, ToolFuture, ToolOutput},
};
use xw_agent_types::ToolDeclaration;

use crate::client::Client;

const MAX_RESULT: usize = 32 * 1024;

fn alias(server: &str, name: &str) -> String {
    let prefix = format!("mcp__{server}__");
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe == name && prefix.len() + name.len() <= 64 {
        return prefix + name;
    }
    let digest = format!("{:x}", Sha256::digest(name));
    let limit = (64 - prefix.len() - 13).min(safe.len());
    format!("{prefix}{}_{}", &safe[..limit], &digest[..12])
}

pub(crate) struct McpTool {
    pub name: String,
    pub revoked: CancellationToken,
    pub definition: ToolDeclaration,
    validator: jsonschema::Validator,
    client: Client,
}

impl McpTool {
    pub fn new(
        server: &str,
        tool: Tool,
        client: Client,
        parent: &CancellationToken,
    ) -> Option<Self> {
        let name = tool.name.into_owned();
        let schema = Value::Object((*tool.input_schema).clone());
        if name.trim().is_empty() || schema.get("type")?.as_str()? != "object" {
            return None;
        }
        let validator = jsonschema::validator_for(&schema).ok()?;
        let definition = ToolDeclaration {
            name: alias(server, &name),
            description: tool
                .description
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.into_owned())
                .unwrap_or_else(|| name.clone()),
            parameters_json: schema.to_string(),
            constrained_sampling_json: None,
        };
        Some(Self {
            name,
            definition,
            validator,
            client,
            revoked: parent.child_token(),
        })
    }
}

impl AgentTool for McpTool {
    fn declaration(&self) -> ToolDeclaration {
        self.definition.clone()
    }

    fn execute<'a>(
        &'a self,
        args: &'a str,
        ctx: &'a dyn ToolContext,
    ) -> ToolFuture<'a, ToolOutput> {
        Box::pin(async move {
            let invalid = || ToolError::Failed("MCP 工具参数不符合声明".into());
            let input: Value = serde_json::from_str(args).map_err(|_| invalid())?;
            if !self.validator.is_valid(&input) {
                return Err(invalid());
            }
            let Value::Object(args) = input else {
                return Err(invalid());
            };
            let result = tokio::select! {
                biased;
                _ = self.revoked.cancelled() => return Err(ToolError::Failed("工具已失效".into())),
                result = self.client.call(self.name.clone(), args, ctx.cancellation()) => result?,
            };
            output(result)
        })
    }
}

fn output(result: CallToolResult) -> Result<ToolOutput, ToolError> {
    let mut text = result
        .structured_content
        .map(|data| data.to_string())
        .unwrap_or_default();
    for block in result.content {
        if text.len() > MAX_RESULT {
            break;
        }
        if let Some(part) = block.as_text()
            && part.text != text
        {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&part.text);
        }
    }
    if text.is_empty() {
        text = "MCP 未返回文本或结构化内容".into();
    }
    if text.len() > MAX_RESULT {
        let suffix = "\n[结果已截断]";
        text.truncate(text.floor_char_boundary(MAX_RESULT - suffix.len()));
        text.push_str(suffix);
    }
    if result.is_error == Some(true) {
        return Err(ToolError::Failed(text));
    }
    Ok(ToolOutput {
        text,
        metadata_json: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_stable_and_results_are_bounded() {
        let name = alias("lab", &"传感器".repeat(100));
        assert!(name.len() <= 64 && name.is_ascii());
        assert_eq!(alias("lab", "weather"), "mcp__lab__weather");
        assert_ne!(alias("lab", "read.temp"), alias("lab", "read_temp"));
        assert_ne!(alias("lab", "read"), alias("home", "read"));
        let result = serde_json::from_value(serde_json::json!({
            "content":[{"type":"text","text":"测试".repeat(10_000)}]
        }))
        .unwrap();
        let text = output(result).unwrap().text;
        assert!(text.len() <= MAX_RESULT && text.ends_with("[结果已截断]"));
    }
}
