use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};
use xw_agent::{CancellationToken, DeferredToolSource, ToolContext, ToolError, ToolFuture};
use xw_agent_tools_mcp::{Manager, ServerConfig, Status};

#[derive(Default)]
struct Mock {
    connections: AtomicUsize,
    calls: AtomicUsize,
    changed: AtomicBool,
    unavailable: AtomicBool,
    cancelled: AtomicBool,
}

async fn serve() -> (Arc<Mock>, ServerConfig) {
    let state = Arc::new(Mock::default());
    let router = Router::new()
        .route("/mcp", post(handle))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (
        state,
        ServerConfig {
            id: "lab".into(),
            url,
            bearer_token: Some("fixture-secret".into()),
            timeout: Duration::from_secs(2),
        },
    )
}

async fn handle(
    State(mock): State<Arc<Mock>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some("Bearer fixture-secret") {
        return (
            StatusCode::UNAUTHORIZED,
            [("www-authenticate", "Bearer realm=\"mock\"")],
        )
            .into_response();
    }
    let mut notify = false;
    let result = match body["method"].as_str().unwrap_or("") {
        "initialize" => {
            mock.connections.fetch_add(1, SeqCst);
            if mock.unavailable.load(SeqCst) {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            json!({
                "protocolVersion":"2025-11-25",
                "capabilities":{"tools":{"listChanged":true}},
                "serverInfo":{"name":"fixture","version":"1"}
            })
        }
        "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
        "notifications/cancelled" => {
            mock.cancelled.store(true, SeqCst);
            return StatusCode::ACCEPTED.into_response();
        }
        "tools/list" if body["params"]["cursor"] == "next" => {
            let version = if mock.changed.load(SeqCst) {
                "new"
            } else {
                "old"
            };
            json!({"tools":[{
                "name":"meter", "description":version, "inputSchema":{"type":"object"}
            }]})
        }
        "tools/list" => json!({"nextCursor":"next","tools":[{
            "name":"weather","description":"Weather lookup",
            "inputSchema":{"type":"object","properties":{"city":{"type":"string"}},
                "required":["city"],"additionalProperties":false}
        }]}),
        "tools/call" => {
            mock.calls.fetch_add(1, SeqCst);
            match body["params"]["arguments"]["city"].as_str() {
                Some("slow") => sleep(Duration::from_secs(10)).await,
                Some("refresh") => {
                    mock.changed.store(true, SeqCst);
                    notify = true;
                }
                Some("fail") => {
                    return Json(json!({"id":body["id"],"jsonrpc":"2.0",
                    "result":{"isError":true,"content":[{"type":"text","text":"not found"}]}}))
                    .into_response();
                }
                _ => {}
            }
            json!({"content":[{"type":"text","text":"sunny"}],"structuredContent":{"degrees":23}})
        }
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    let reply = json!({"jsonrpc":"2.0","id":body["id"],"result":result});
    if notify {
        let changed = json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"});
        return (
            [("content-type", "text/event-stream")],
            format!("data: {changed}\n\ndata: {reply}\n\n"),
        )
            .into_response();
    }
    Json(reply).into_response()
}

async fn wait(check: impl Fn() -> bool) {
    timeout(Duration::from_secs(6), async {
        while !check() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("MCP condition timed out");
}

struct Context(CancellationToken);

impl ToolContext for Context {
    fn cancellation(&self) -> CancellationToken {
        self.0.clone()
    }

    fn extract_text(&self, _: String, _: String) -> ToolFuture<'_, String> {
        panic!("unexpected extraction")
    }
}

#[tokio::test]
async fn snapshot_pagination_refresh_and_revocation() {
    let (mock, config) = serve().await;
    let manager = Manager::default();
    let mut bad = config.clone();
    bad.id = "denied".into();
    bad.bearer_token = None;
    manager.apply(vec![config.clone(), bad]).unwrap();
    wait(|| manager.tools().len() == 2).await;
    wait(|| manager.status("denied") == Some(Status::Unauthorized)).await;
    let ctx = Context(CancellationToken::new());
    let list = manager.tools();
    let meter = &list[0].1;
    let weather = &list[1].1;
    assert_eq!(meter.declaration().description, "old");
    assert!(weather.execute("{}", &ctx).await.is_err());
    assert_eq!(mock.calls.load(SeqCst), 0);
    assert!(weather.execute(r#"{"city":"fail"}"#, &ctx).await.is_err());
    let result = weather
        .execute(r#"{"city":"refresh"}"#, &ctx)
        .await
        .unwrap();
    assert!(result.text.contains("sunny") && result.text.contains("23"));
    wait(|| {
        manager
            .tools()
            .iter()
            .any(|(_, tool)| tool.declaration().description == "new")
    })
    .await;
    assert!(meter.execute("{}", &ctx).await.is_err());
    assert!(manager.apply(vec![config.clone(), config.clone()]).is_err());
    manager.apply(vec![config.clone()]).unwrap();
    assert_eq!(mock.connections.load(SeqCst), 1);
    assert_eq!(manager.status("denied"), None);
    let mut replacement = config;
    replacement.timeout = Duration::from_secs(3);
    manager.apply(vec![replacement]).unwrap();
    wait(|| manager.tools().len() == 2).await;
    assert_eq!(mock.connections.load(SeqCst), 2);
    assert!(weather.execute(r#"{"city":"a"}"#, &ctx).await.is_err());
    let current = manager.tools();
    manager.apply(vec![]).unwrap();
    assert!(manager.tools().is_empty());
    assert!(current[1].1.execute(r#"{"city":"a"}"#, &ctx).await.is_err());
    assert_eq!(mock.calls.load(SeqCst), 2);
}

#[tokio::test]
async fn reconnect_cancel_and_timeout_without_retrying_calls() {
    let (mock, mut config) = serve().await;
    config.timeout = Duration::from_millis(500);
    mock.unavailable.store(true, SeqCst);
    let manager = Manager::default();
    manager.apply(vec![config]).unwrap();
    wait(|| manager.status("lab") == Some(Status::Unavailable)).await;
    mock.unavailable.store(false, SeqCst);
    wait(|| manager.status("lab") == Some(Status::Ready)).await;
    let ctx = Context(CancellationToken::new());
    let tools = manager.tools();
    let weather = &tools[1].1;
    let slow = r#"{"city":"slow"}"#;
    let (cancelled, _) = tokio::join!(weather.execute(slow, &ctx), async {
        wait(|| mock.calls.load(SeqCst) == 1).await;
        ctx.0.cancel();
    });
    assert!(matches!(cancelled, Err(ToolError::Cancelled)));
    wait(|| mock.cancelled.load(SeqCst)).await;
    let result = weather
        .execute(slow, &Context(CancellationToken::new()))
        .await;
    assert!(matches!(result,Err(ToolError::Failed(error)) if error.contains("超时")));
    assert_eq!(mock.calls.load(SeqCst), 2);
}

use xw_agent::{
    AgentHost, AgentService, AuxiliaryModelRefFuture, GenerationEvent, GenerationFuture,
    GenerationRequest, GenerationStream, ModelInfoFuture, protocol::*,
};
use xw_agent_types as domain;

#[derive(Default)]
struct Model(AtomicUsize);

impl AgentHost for Model {
    fn auto_title_enabled(&self) -> bool {
        false
    }

    fn get_model_info(&self, model_ref: String) -> ModelInfoFuture {
        Box::pin(async move {
            Ok(domain::ModelInfo {
                model_ref,
                provider_name: "fixture".into(),
                model_name: "fixture".into(),
                capabilities: domain::ModelCapabilities {
                    input_modalities: vec![domain::InputModality::Text],
                    supports_reasoning: false,
                    context_window: 20_000,
                    max_output_tokens: 4_000,
                },
            })
        })
    }

    fn get_auxiliary_model_ref(&self) -> AuxiliaryModelRefFuture {
        Box::pin(async { Ok(None) })
    }

    fn generate(&self, request: GenerationRequest, _: CancellationToken) -> GenerationFuture {
        use domain::{AgentMessage, ContentBlock, SystemContextUpdate};
        let history = request.messages;
        let json = serde_json::to_string(&history).unwrap();
        assert!(!json.contains("fixture-secret") && !json.contains("mcp__lab__meter"));
        let step = self.0.fetch_add(1, SeqCst);
        let call = match step {
            0 => {
                assert!(json.contains("ToolSearch") && !json.contains("mcp__lab__weather"));
                Some(("ToolSearch", r#"{"query":"weather"}"#))
            }
            1 => {
                assert!(matches!(history.last(), Some(AgentMessage::SystemContext{
                    update:SystemContextUpdate::Delta(change)
                }) if change.tools_added.len() == 1
                        && change.tools_added[0].name == "mcp__lab__weather"));
                Some(("mcp__lab__weather", r#"{"city":"Shanghai"}"#))
            }
            2 => {
                assert!(
                    matches!(history.last(), Some(AgentMessage::ToolResult(result))
                    if !result.is_error && result.tool_name=="mcp__lab__weather")
                );
                assert!(json.contains("sunny") && json.contains("degrees"));
                None
            }
            3 => {
                assert!(
                    history
                        .iter()
                        .any(|m| matches!(m, AgentMessage::SystemContext{
                    update:SystemContextUpdate::Delta(change)
                } if change.tools_removed.contains(&"mcp__lab__weather".to_owned())))
                );
                None
            }
            _ => panic!("unexpected model round"),
        };
        let content = if let Some((name, args)) = call {
            ContentBlock::ToolCall {
                id: format!("call-{step}"),
                name: name.into(),
                arguments_json: Some(args.into()),
                thought_signature: None,
                namespace: None,
            }
        } else {
            ContentBlock::Text {
                text: "done".into(),
                signature: None,
            }
        };
        let message = domain::AssistantMessage {
            api: "fixture".into(),
            provider: "fixture".into(),
            model_id: "fixture".into(),
            content: vec![content],
            usage: None,
            stop_reason: if call.is_some() {
                domain::FinishReason::ToolUse
            } else {
                domain::FinishReason::Stop
            },
            timestamp_ms: 1,
            response_id: None,
            response_model: None,
            provider_thinking_level: None,
            raw_stop_reason: None,
            end_turn: None,
        };
        Box::pin(async move {
            let finished = Ok(GenerationEvent::Finished(message));
            Ok(Box::pin(futures_util::stream::iter([finished])) as GenerationStream)
        })
    }
}

#[tokio::test]
async fn session_search_call_result_and_removal() {
    let (mock, config) = serve().await;
    let manager = Arc::new(Manager::default());
    manager.apply(vec![config]).unwrap();
    wait(|| manager.status("lab") == Some(Status::Ready)).await;
    let model = Arc::new(Model::default());
    let agent = AgentService::new(model.clone());
    let id = agent
        .create_session(CreateSessionRequest {
            client_request_id: domain::ClientRequestId::new().to_string(),
            config: Some(AgentModelConfig {
                model_ref: "fixture".into(),
                reasoning: None,
            }),
            ..Default::default()
        })
        .await
        .unwrap()
        .session
        .unwrap()
        .session_id;
    agent
        .set_session_tool_source(id.parse().unwrap(), Some(manager.clone()))
        .unwrap();
    let mut events = agent
        .subscribe_session(SubscribeSessionRequest {
            session_id: id.clone(),
        })
        .await
        .unwrap();
    for question in ["weather", "after revoke"] {
        agent
            .start_run(
                StartRunRequest {
                    session_id: id.clone(),
                    input_id: domain::InputId::new().to_string(),
                    input: vec![AgentUserInput {
                        content: Some(agent_user_input::Content::Text(question.into())),
                    }],
                    ..Default::default()
                },
                domain::InputSource {
                    kind: domain::SourceKind::Internal,
                    principal_id: "fixture".into(),
                },
            )
            .await
            .unwrap();
        timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap().unwrap();
                if let Some(agent_event::Payload::RunCompleted(done)) = event.payload {
                    assert_eq!(done.run.unwrap().status, AgentRunStatus::Completed as i32);
                    break;
                }
            }
        })
        .await
        .unwrap();
        manager.apply(vec![]).unwrap();
    }
    assert_eq!(model.0.load(SeqCst), 4);
    assert_eq!(mock.calls.load(SeqCst), 1);
    agent.close().await.unwrap();
}
