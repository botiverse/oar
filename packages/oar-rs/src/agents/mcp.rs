//! MCP on stdio. Multiple requests can be in flight, including scoped waits.
//! Only the caller's configured registry is visible to MCP.
use super::*;
use crate::mcp::ToolServer;
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio_util::codec::{FramedRead, LinesCodec};

const INSTRUCTIONS: &str = "Call the runtimes tool to discover which runtimes this server offers for delegation and whether each is installed. run starts one and waits until its turn ends. For parallel work, spawn several and collect them with wait. A subagent sees nothing of this conversation: put everything it needs in the task. Continue one with send, or later with run and resume set to its sessionId.";

fn string(args: &Value, name: &str) -> Result<Option<String>> {
    args.get(name)
        .map(|v| {
            v.as_str()
                .map(String::from)
                .ok_or_else(|| Error::invalid(format!("{name} must be a string")))
        })
        .transpose()
}
fn required(args: &Value, name: &str) -> Result<String> {
    string(args, name)?
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::invalid(format!("{name} is required")))
}
fn spawn_options(args: &Value) -> Result<SpawnOptions> {
    Ok(SpawnOptions {
        runtime: required(args, "runtime")?,
        task: required(args, "task")?,
        name: string(args, "name")?,
        cwd: string(args, "cwd")?.map(PathBuf::from),
        model: string(args, "model")?,
        effort: string(args, "effort")?,
        service_tier: string(args, "serviceTier")?,
        resume: string(args, "resume")?,
        env: Environment::default(),
    })
}
async fn installed(r: &Runtime) -> Value {
    let mut entry = json!({"runtime":r.id});
    match r.installation().await {
        Err(e) => {
            entry["installation"] = "unknown".into();
            entry["error"] = e.to_string().into();
            return entry;
        }
        Ok(snapshot) => {
            entry["installation"] = json!(snapshot)["kind"].clone();
            if let Installation::Available {
                via: InstallationVia::Executable,
                version: Some(v),
                ..
            } = snapshot
            {
                entry["version"] = v.into()
            }
        }
    }
    if let Some(why) = r.refused_session_options.get("env") {
        entry["spawnable"] = false.into();
        entry["reason"] = why.clone().into()
    }
    entry
}
async fn invoke(
    crew: &Subagents,
    method: &str,
    args: Value,
    signal: CancellationToken,
) -> Result<Value> {
    let agent = || {
        let id = required(&args, "id")?;
        crew.get(&id)
            .ok_or_else(|| Error::invalid(format!("no subagent {id}; the list tool names them")))
    };
    match method {
        "runtimes" => Ok(json!(
            futures_util::future::join_all(crew.registry().iter().map(installed)).await
        )),
        "spawn" | "run" => {
            let options = spawn_options(&args)?;
            let owner = crew.clone();
            // Cancelling an MCP request only cancels the caller's wait.
            // Finish opening the managed child so its report remains readable.
            let spawning = tokio::spawn(async move { owner.spawn(options).await });
            match spawning
                .await
                .map_err(|_| Error::protocol("subagent open failed"))?
            {
                SpawnResult::Refused { code, reason } => {
                    Ok(json!({"kind":"refused","code":code,"reason":reason}))
                }
                SpawnResult::Spawned { agent } => {
                    if method == "run"
                        && let Some(report) = crew.next(&agent.id, Some(signal)).await
                    {
                        return Ok(json!(report));
                    }
                    Ok(json!(agent.info()))
                }
            }
        }
        "send" => {
            let mode = match string(&args, "mode")?.as_deref() {
                None | Some("followup") => SendMode::Followup,
                Some("steer") => SendMode::Steer,
                Some("queue") => SendMode::Queue,
                _ => return Err(Error::invalid("mode must be followup, steer or queue")),
            };
            Ok(json!(
                agent()?.send(required(&args, "message")?, mode).await?
            ))
        }
        "wait" => {
            let ids = args
                .get("ids")
                .map(|v| {
                    serde_json::from_value::<Vec<String>>(v.clone())
                        .map_err(|_| Error::invalid("ids must be an array of strings"))
                })
                .transpose()?;
            let ms = args
                .get("timeoutMs")
                .map(|v| {
                    v.as_f64()
                        .ok_or_else(|| Error::invalid("timeoutMs must be a number"))
                })
                .transpose()?
                .unwrap_or(30_000.)
                .clamp(0., 600_000.);
            let reports = crew
                .wait(WaitOptions {
                    ids,
                    timeout: Some(Duration::from_millis(ms as u64)),
                    signal: Some(signal),
                })
                .await?;
            Ok(json!({"reports":reports}))
        }
        "list" => Ok(
            json!({"agents":crew.list(),"unread":crew.unread().iter().map(|r|json!({"id":r.id,"turn":r.turn})).collect::<Vec<_>>()}),
        ),
        "interrupt" => Ok(json!(agent()?.interrupt().await?)),
        "close" => {
            let a = agent()?;
            a.close().await?;
            Ok(json!(a.info()))
        }
        _ => Err(Error::invalid("unknown subagent tool")),
    }
}
pub fn subagent_tools(crew: &Subagents) -> Vec<HostTool> {
    let entries: Vec<Value> =
        serde_json::from_str(include_str!("../../assets/subagent-tools.json"))
            .expect("bundled MCP schemas");
    entries.into_iter().map(|def|{
        let crew=crew.clone();
        let name=def["name"].as_str().expect("tool name").to_string();
        let schema=def.get("outputSchema").cloned();
        let structured=schema.is_some();
        let mut tool=HostTool::new(name.clone(),def["inputSchema"].clone(),move|args,ctx|{
            let crew=crew.clone();let name=name.clone();
            async move{
                let result=match invoke(&crew,&name,args,ctx.signal).await{
                    Ok(v)=>v,Err(Error::Invalid(why))=>return Ok(HostToolResult::error(why)),Err(e)=>return Err(e)
                };
                let mut text=serde_json::to_string_pretty(&result)?;
                if !matches!(name.as_str(),"wait"|"list"|"run"){
                    let pending=crew.unread().iter().map(|r|format!("{} (turn {})",r.id,r.turn)).collect::<Vec<_>>().join(", ");
                    if !pending.is_empty(){text.push_str(&format!("\n\nFinished with unread reports: {pending}. Call wait to read them."))}
                }
                Ok(HostToolResult{is_error:matches!(result["kind"].as_str(),Some("refused"|"rejected")),
                    structured_content:structured.then_some(result),..HostToolResult::text(text)})
            }
        });
        tool.output_schema=schema;tool.description=def["description"].as_str().map(str::to_owned);tool
    }).collect()
}
/// Serve until EOF or cancellation, then close the crew and all open sessions.
pub async fn serve_subagent_mcp(
    input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
    crew: Subagents,
    signal: CancellationToken,
) -> Result<()> {
    let server = Arc::new(ToolServer::new(
        ServeMcpToolsOptions {
            name: "oar".into(),
            tools: subagent_tools(&crew),
            instructions: Some(INSTRUCTIONS.into()),
        },
        Some(env!("CARGO_PKG_VERSION").into()),
    )?);
    let mut lines = FramedRead::new(input, LinesCodec::new_with_max_length(16 * 1024 * 1024));
    let mut pending = FuturesUnordered::new();
    let serving:Result<()>=async{
        loop{
            tokio::select!{
                biased;
                _=signal.cancelled()=>break,
                Some(reply)=pending.next(),if !pending.is_empty()=>{
                    if let Some(reply)=reply{
                        let mut bytes=serde_json::to_vec(&reply)?;bytes.push(b'\n');
                        tokio::select!{
                            biased;
                            _=signal.cancelled()=>break,
                            result=async{output.write_all(&bytes).await?;output.flush().await}=>result?
                        }
                    }
                }
                line=lines.next()=>{
                    let Some(line)=line else{break};
                    let line=line.map_err(|_|Error::protocol("invalid MCP line"))?;
                    let Ok(msg)=serde_json::from_str::<Value>(&line)else{continue};
                    if msg["method"]=="notifications/cancelled"{server.cancel("",&msg["params"]["requestId"]);continue}
                    if !msg.is_object()||msg.get("id").is_none(){continue}
                    let server=server.clone();
                    pending.push(async move{server.answer(&msg,"").await});
                }
            }
        }
        Ok(())
    }.await;
    server.abort_all();
    drop(pending);
    let cleanup = crew.close().await;
    serving.and(cleanup)
}
