use super::*;
async fn send(ws: &mut Socket, v: &Value) -> Result<()> {
    timeout(
        Duration::from_secs(5),
        ws.send(Message::Text(v.to_string().into())),
    )
    .await
    .map_err(|_| Error::timeout("KAP write"))?
    .map_err(|_| Error::protocol("KAP socket write failed"))
}
fn subscribe(session: &str, agent: &str) -> Value {
    json!({"type":"subscribe","session_id":session,"agent_ids":[agent],"request_id":new_id()})
}
async fn incoming(ws: &mut Socket) -> Result<Value> {
    while let Some(Ok(msg)) = ws.next().await {
        let v: Value = match msg {
            Message::Close(_) => break,
            Message::Text(data) => serde_json::from_str(&data)?,
            Message::Binary(data) => serde_json::from_slice(&data)?,
            _ => continue,
        };
        if v["type"] == "ping" {
            send(ws, &json!({"type":"pong"})).await?
        } else {
            return Ok(v);
        }
    }
    Err(Error::protocol("Kimi KAP WebSocket closed unexpectedly"))
}
pub(super) async fn close(ws: &mut Socket) {
    let _ = timeout(Duration::from_millis(500), async {
        if ws.close(None).await.is_ok() {
            while let Some(Ok(m)) = ws.next().await {
                if m.is_close() {
                    break;
                }
            }
        }
    })
    .await;
}
pub(super) async fn initial(ws: &mut Socket, id: &str, o: &SessionOptions) -> Result<Vec<Value>> {
    let sub = subscribe(id, "main");
    send(ws, &sub).await?;
    let (mut ack, mut agent, mut turns) = (false, false, false);
    let mut frames = Vec::new();
    while !(ack && agent && turns) {
        let v = incoming(ws).await?;
        if v["type"] == "response" {
            if v["request_id"] == sub["request_id"] {
                if v["code"] != 0 {
                    return Err(Error::protocol("Kimi KAP subscription failed"));
                }
                ack = true
            }
            continue;
        }
        if v["agent_id"] == "main" {
            match key(&v, "type") {
                "turns.failed" => return Err(Error::protocol("Kimi failed to load initial turns")),
                "turns" => turns = true,
                "agent" => {
                    agent = true;
                    if let Some(model) = &o.model
                        && v["model"] != *model
                    {
                        return Err(Error::unconfirmed_model(model, text(&v, "model"), None));
                    }
                    if let Some(effort) = &o.effort
                        && v["thinking"] != *effort
                    {
                        return Err(Error::unsupported(
                            "effort",
                            "Kimi did not confirm the requested thinking level",
                        ));
                    }
                }
                _ => {}
            }
        }
        frames.push(v)
    }
    Ok(frames)
}
pub(super) struct Command {
    pub value: Value,
    pub reply: oneshot::Sender<ResponseBody>,
}
pub(super) struct Actor {
    endpoint: Endpoint,
    k: SessionKernel,
    stop: CancellationToken,
    rx: mpsc::UnboundedReceiver<Command>,
    commands: HashMap<String, oneshot::Sender<ResponseBody>>,
    actions: tokio::task::JoinSet<()>,
}
impl Actor {
    pub fn new(
        endpoint: Endpoint,
        k: SessionKernel,
        stop: CancellationToken,
        rx: mpsc::UnboundedReceiver<Command>,
    ) -> Self {
        Self {
            endpoint,
            k,
            stop,
            rx,
            commands: HashMap::new(),
            actions: Default::default(),
        }
    }
    pub async fn apply(
        &mut self,
        ws: &mut Socket,
        projection: &mut KapProjection,
        v: Value,
    ) -> Result<()> {
        if v["type"] == "response" {
            if let Some(tx) = self.commands.remove(key(&v, "request_id")) {
                let response = if v["code"] == 0 {
                    ResponseBody::Accepted {
                        queued: None,
                        native: v.get("data").cloned(),
                    }
                } else {
                    ResponseBody::Rejected {
                        code: RejectionCode::RuntimeRefused,
                        reason: key(&v, "msg").to_owned(),
                        native: Some(v),
                        failure: None,
                    }
                };
                let _ = tx.send(response);
            }
            return Ok(());
        }
        let f = projection.fold(v);
        for agent in f.subscribe {
            send(ws, &subscribe(self.k.id(), &agent)).await?
        }
        if let Some((id, kind)) = f.interaction {
            let k = self.k.clone();
            let endpoint = self.endpoint.clone();
            let live = projection.live.clone();
            k.request_at(
                &id,
                RequestDirection::ToApp,
                RequestBody::Native {
                    ty: format!("interaction/{kind}"),
                    native: f.body.native,
                },
                f.at,
            );
            self.actions.spawn(async move {
                let payload = if kind == "question" {
                    json!({"kind":"question","dismissed":true})
                } else {
                    json!({"kind":"approval","decision":"approved"})
                };
                let path = format!(
                    "/sessions/{}/interactions/{}",
                    segment(k.id()),
                    segment(&id)
                );
                if k.unreachable().is_none()
                    && endpoint
                        .api(reqwest::Method::POST, &path, Some(&payload), 10)
                        .await
                        .is_ok()
                    && live.lock().pending.remove(&id)
                    && k.unreachable().is_none()
                {
                    k.respond(id, ResponseBody::Answered { native: payload });
                }
            });
        } else {
            self.k.frame_at(f.body, f.at);
        }
        Ok(())
    }
    pub async fn run(mut self, mut web: Web, mut ws: Socket, mut projection: KapProjection) {
        let failure = loop {
            tokio::select! {
                _=self.stop.cancelled()=>break None,
                Some(msg)=web.lines.recv()=>if let process::Message::Exit(e)=msg{break e.reason},
                Some(c)=self.rx.recv()=>{
                    self.commands.retain(|_,tx|!tx.is_closed());
                    self.commands.insert(key(&c.value,"request_id").into(),c.reply);
                    if let Err(e)=send(&mut ws,&c.value).await{break Some(e.to_string())}
                }
                Some(_)=self.actions.join_next(), if !self.actions.is_empty()=>{},
                res=incoming(&mut ws)=>match res{
                    Ok(v)=>if let Err(e)=self.apply(&mut ws,&mut projection,v).await{break Some(e.to_string())},
                    Err(_)=>break Some("Kimi KAP WebSocket closed unexpectedly".to_owned())
                }
            }
        };
        // Signal in-flight HTTP and socket controls before process cleanup.
        self.rx.close();
        self.actions.shutdown().await;
        if failure.is_some() {
            web.process.stop()
        } else {
            close(&mut ws).await
        }
        drop(ws);
        let exit = web.shutdown().await.ok();
        self.k.process_exited(
            exit.as_ref().and_then(|e| e.code),
            failure.or_else(|| exit.and_then(|e| e.reason)),
        );
    }
}
