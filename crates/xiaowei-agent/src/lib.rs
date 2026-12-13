//! Gateway integration; the core owns sessions and the worker owns model configuration.
pub mod gateway;
#[allow(dead_code)]
mod gateway_binding;
mod generation;
pub use xw_agent_llm::message_codec;
pub mod tools;

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use xw_agent::{AgentError, AgentService};
use xw_gateway::Client;

pub struct Agent {
    pub service: Arc<AgentService>,
    generation: Arc<generation::GatewayGeneration>,
    tools: Mutex<Option<tools::ToolAssembly>>,
    cancel: xw_agent::CancellationToken,
    ready: AtomicBool,
}

impl Agent {
    pub fn new() -> Arc<Self> {
        let generation = Arc::new(generation::GatewayGeneration::default());
        Arc::new(Self {
            service: Arc::new(AgentService::new(generation.clone())),
            generation,
            tools: Mutex::new(None),
            cancel: xw_agent::CancellationToken::new(),
            ready: AtomicBool::new(false),
        })
    }

    pub async fn open(
        root: PathBuf,
        inspect_cli: Option<PathBuf>,
    ) -> Result<Arc<Self>, AgentError> {
        let generation = Arc::new(generation::GatewayGeneration::default());
        let mut service = AgentService::open(generation.clone(), root).await?;
        if let Some(cli) = inspect_cli
            && let Err(error) = load_inspect_skill(&mut service, &cli).await
        {
            log::warn!(
                "Agent inspect skill unavailable path={} error={error}",
                cli.display()
            );
        }
        Ok(Arc::new(Self {
            service: Arc::new(service),
            generation,
            tools: Mutex::new(None),
            cancel: xw_agent::CancellationToken::new(),
            ready: AtomicBool::new(false),
        }))
    }

    pub async fn activate(
        self: &Arc<Self>,
        client: Client,
    ) -> Result<(), xw_gateway::GatewayError> {
        let assembly =
            tools::ToolAssembly::start(&self.service, client.clone(), self.cancel.clone()).await?;
        {
            let mut tools = self.tools.lock().unwrap();
            if !self.cancel.is_cancelled() {
                *tools = Some(assembly);
                self.generation.bind(client);
                self.ready.store(true, Ordering::Release);
                self.service.start_maintenance();
                return Ok(());
            }
        }
        assembly.close().await;
        Err(xw_gateway::GatewayError::new(
            xw_gateway::ErrorCode::OwnerUnavailable,
            "Agent closed",
        ))
    }
    pub fn ready(&self) -> bool {
        self.ready.load(Ordering::Acquire) && self.generation.ready()
    }

    pub fn cancel(&self) {
        let tools = self.tools.lock().unwrap();
        self.ready.store(false, Ordering::Release);
        self.cancel.cancel();
        if let Some(tools) = tools.as_ref() {
            tools.cancel();
        }
        self.service.cancel_all();
        self.generation.clear();
    }

    pub async fn close(&self) -> Result<(), AgentError> {
        let tools = {
            let mut tools = self.tools.lock().unwrap();
            self.ready.store(false, Ordering::Release);
            self.cancel.cancel();
            tools.take()
        };
        if let Some(tools) = tools {
            tools.close().await;
        }
        let result = self.service.close().await;
        self.generation.clear();
        result
    }

    pub async fn test_web_search_provider(
        &self,
        provider: i32,
    ) -> Result<
        proto_desktop_rs::xiaowei::desktop::WebSearchProviderTestResult,
        xw_gateway::GatewayError,
    > {
        let (client, cancel) = self
            .tools
            .lock()
            .unwrap()
            .as_ref()
            .ok_or_else(|| {
                xw_gateway::GatewayError::new(
                    xw_gateway::ErrorCode::OwnerUnavailable,
                    "Agent inactive",
                )
            })?
            .test_client();
        Ok(tools::test_provider(client, provider, cancel).await)
    }
}

async fn load_inspect_skill(service: &mut AgentService, cli: &Path) -> Result<(), &'static str> {
    let directory = cli
        .parent()
        .filter(|directory| directory.is_absolute())
        .ok_or("expected an absolute CLI path")?;
    let mut command = tokio::process::Command::new(cli);
    command.arg("skill").kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .map_err(|_| "CLI timed out")?
        .map_err(|_| "could not execute the CLI")?;
    if !output.status.success() {
        return Err("CLI exited unsuccessfully");
    }
    let content = std::str::from_utf8(&output.stdout).map_err(|_| "invalid UTF-8")?;
    service.register_builtin_skill(content, directory)?;
    log::debug!("Agent inspect skill registered path={}", cli.display());
    Ok(())
}
