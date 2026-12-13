use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock},
    time::Duration,
};

use tokio::{sync::watch, time::sleep};
use xw_agent_runtime::{
    CancellationToken,
    tools::{AgentTool, DeferredToolSource},
};

use crate::{
    ServerConfig,
    client::{self, Client},
    tool::McpTool,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Status {
    #[default]
    Connecting,
    Ready,
    TimedOut,
    Unauthorized,
    Unavailable,
}

#[derive(Default)]
struct Catalog {
    tools: BTreeMap<String, Arc<McpTool>>,
}

struct Server {
    config: ServerConfig,
    status: watch::Receiver<Status>,
    stop: CancellationToken,
    catalog: Arc<RwLock<Catalog>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

/// Create one manager per distinct binding scope. No global service registry.
#[derive(Default)]
pub struct Manager {
    servers: RwLock<BTreeMap<String, Server>>,
}

impl Manager {
    /// Apply a complete snapshot. Connections progress independently on the Tokio runtime.
    pub fn apply(&self, configs: Vec<ServerConfig>) -> Result<(), &'static str> {
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| "missing Tokio runtime")?;
        let mut desired = BTreeMap::new();
        for config in configs {
            config.validate()?;
            if desired.insert(config.id.clone(), config).is_some() {
                return Err("duplicate MCP server id");
            }
        }
        let mut servers = self.servers.write().unwrap();
        servers.retain(|id, server| desired.get(id) == Some(&server.config));
        for (id, config) in desired {
            servers.entry(id).or_insert_with(|| {
                let stop = CancellationToken::new();
                let catalog = Arc::new(RwLock::new(Catalog::default()));
                let (updates, status) = watch::channel(Status::Connecting);
                runtime.spawn(maintain(
                    config.clone(),
                    catalog.clone(),
                    stop.clone(),
                    updates,
                ));
                Server {
                    config,
                    status,
                    catalog,
                    stop,
                }
            });
        }
        Ok(())
    }

    pub fn status(&self, id: &str) -> Option<Status> {
        let servers = self.servers.read().unwrap();
        Some(*servers.get(id)?.status.borrow())
    }

    /// Wait for the first success or failure of each server in the current snapshot.
    pub async fn wait_for_initial(&self) {
        let receivers: Vec<_> = self
            .servers
            .read()
            .unwrap()
            .values()
            .map(|server| server.status.clone())
            .collect();
        for mut status in receivers {
            let _ = status.wait_for(|s| *s != Status::Connecting).await;
        }
    }
}

impl DeferredToolSource for Manager {
    fn tools(&self) -> Vec<(String, Arc<dyn AgentTool>)> {
        let mut tools = Vec::new();
        for (id, server) in self.servers.read().unwrap().iter() {
            for tool in server.catalog.read().unwrap().tools.values() {
                let key = format!("mcp.{id}.{}", tool.name);
                tools.push((key, tool.clone() as Arc<dyn AgentTool>));
            }
        }
        tools
    }
}

async fn maintain(
    config: ServerConfig,
    catalog: Arc<RwLock<Catalog>>,
    stop: CancellationToken,
    updates: watch::Sender<Status>,
) {
    let mut delay = Duration::from_secs(1);
    loop {
        let status = tokio::select! {
            biased;
            _ = stop.cancelled() => return,
            Err(status) = connected(&config, &catalog, &stop, &updates) => status,
        };
        catalog.write().unwrap().tools.clear();
        let previous = updates.send_replace(status);
        if previous == Status::Ready {
            delay = Duration::from_secs(1);
        }
        if previous != status {
            log::warn!("MCP server={} status={status:?}", config.id);
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = sleep(delay) => {}
        }
        delay = (delay * 2).min(Duration::from_secs(60));
    }
}

async fn connected(
    config: &ServerConfig,
    catalog: &RwLock<Catalog>,
    stop: &CancellationToken,
    updates: &watch::Sender<Status>,
) -> Result<(), Status> {
    let service = client::connect(config).await?;
    let changed = service.service().0.clone();
    let client = Client {
        peer: service.peer().clone(),
        timeout: config.timeout,
        reconnect: Arc::default(),
    };
    let connection = stop.child_token();
    let _revoke = connection.clone().drop_guard();
    let ended = service.waiting();
    tokio::pin!(ended);
    loop {
        let mut tools = BTreeMap::new();
        for tool in client.list().await? {
            let Some(tool) = McpTool::new(&config.id, tool, client.clone(), &connection) else {
                log::warn!("MCP server={} skipped invalid declaration", config.id);
                continue;
            };
            if tools
                .insert(tool.definition.name.clone(), Arc::new(tool))
                .is_some()
            {
                return Err(Status::Unavailable);
            }
        }
        {
            let mut current = catalog.write().unwrap();
            for (name, old) in &current.tools {
                match tools.get_mut(name) {
                    Some(new) if old.name == new.name && old.definition == new.definition => {
                        *new = old.clone();
                    }
                    _ => old.revoked.cancel(),
                }
            }
            log::info!("MCP server={} ready tools={}", config.id, tools.len());
            current.tools = tools;
            updates.send_replace(Status::Ready);
        }
        tokio::select! {
            _ = changed.notified() => {}
            _ = &mut ended => return Err(Status::Unavailable),
            _ = client.reconnect.notified() => return Err(Status::Unavailable),
        }
    }
}
