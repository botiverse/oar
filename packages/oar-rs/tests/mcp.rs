use oar::*;
use reqwest::StatusCode;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

fn echo() -> HostTool {
    HostTool::new("echo", json!({"type":"object"}), |v, _| async move {
        Ok(v["text"].as_str().unwrap_or_default().to_owned())
    })
    .description("Return text")
    .annotations(json!({"readOnlyHint":true}))
}
fn request(server: &McpServer, get: bool) -> reqwest::RequestBuilder {
    let McpServer::Http {
        url,
        headers,
        origin,
        ..
    } = server
    else {
        panic!("expected HTTP")
    };
    assert_eq!(origin.as_deref(), Some("serveMcpTools"));
    let c = reqwest::Client::builder().no_proxy().build().unwrap();
    let send = if get {
        c.get(url).header("Accept", "text/event-stream")
    } else {
        c.post(url)
    };
    send.header("Authorization", &headers["Authorization"])
}
fn call(id: u32, name: &str, args: Value) -> Value {
    json!({"jsonrpc":"2.0","method":"tools/call","id":id,"params":{"name":name,"arguments":args}})
}
#[tokio::test]
async fn dynamic_host_tools_and_sse() {
    let mut opts = ServeMcpToolsOptions::new("local", vec![echo()]);
    opts.instructions = Some("hello".into());
    let server = serve_mcp_tools(opts).await.unwrap();
    let s = &server.server;
    let mut resp = request(s, false)
        .json(&json!([
            {"id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26"}},
            {"method":"notifications/initialized"},
            {"id":1,"method":"tools/list"},
            call(2,"echo",json!({"text":"oar"})),call(3,"unknown",json!({})),
            {"id":4,"method":"noOp"}
        ]))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let session = resp.headers()["mcp-session-id"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(session.starts_with("oar-host-tools-"));
    let replies = resp.json::<Value>().await.unwrap();
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(replies[0]["result"]["instructions"], "hello");
    assert_eq!(
        replies[1]["result"]["tools"][0]["annotations"]["readOnlyHint"],
        true
    );
    assert_eq!(replies[2]["result"]["content"][0]["text"], "oar");
    assert_eq!(replies[3]["error"]["code"], -32602);
    assert_eq!(replies[4]["error"]["code"], -32601);
    resp = request(s, true)
        .header("mcp-session-id", &session)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.headers()["content-type"], "text/event-stream");
    assert!(server.set_tools(vec![echo(), echo()]).is_err());
    server.set_tools(vec![]).unwrap();
    let chunk = timeout(Duration::from_secs(3), resp.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&chunk).contains("notifications/tools/list_changed"));
    let next = request(s, false)
        .json(&json!({"method":"tools/list","id":3}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(next["result"]["tools"], json!([]));
    server.close().await.unwrap();
    server.close().await.unwrap();
}
#[tokio::test]
async fn request_boundaries_and_names() {
    for bad in ["__proto__", "", "hello world"] {
        assert!(
            serve_mcp_tools(ServeMcpToolsOptions::new(bad, vec![]))
                .await
                .is_err()
        )
    }
    let server = serve_mcp_tools(ServeMcpToolsOptions::new("test", vec![]))
        .await
        .unwrap();
    let s = &server.server;
    let McpServer::Http { url, .. } = s else {
        unreachable!()
    };
    assert_eq!(
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(url)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        request(s, false)
            .header("origin", "https://example.org")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    for bad in ["[]", "null", "bad json"] {
        assert_eq!(
            request(s, false).body(bad).send().await.unwrap().status(),
            400
        )
    }
    assert_eq!(
        request(s, false)
            .header("mcp-session-id", "a b")
            .body("{}")
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        request(s, false)
            .header("origin", "http://localhost:8080")
            .body("{}")
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    let too_large = request(s, false)
        .body(vec![b'x'; 4 * 1024 * 1024 + 1])
        .send()
        .await
        .unwrap();
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
    server.close().await.unwrap()
}
#[tokio::test]
async fn cancellation_is_scoped_to_one_client() {
    let release = CancellationToken::new();
    let go = release.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let hold = HostTool::new("hold", json!({}), move |_, ctx| {
        let go = go.clone();
        let tx = tx.clone();
        async move {
            let _ = tx.send(ctx.signal.clone());
            tokio::select! {_=ctx.signal.cancelled()=>Ok("cancelled"),_=go.cancelled()=>Ok("ok")}
        }
    });
    let server = serve_mcp_tools(ServeMcpToolsOptions::new("test", vec![hold]))
        .await
        .unwrap();
    let req = |name| request(&server.server, false).header("mcp-session-id", name);
    let start = |name| tokio::spawn(req(name).json(&call(1, "hold", json!({}))).send());
    let a = start("a");
    let ta = timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let b = start("b");
    let tb = timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        req("a")
            .json(&json!({"method":"notifications/cancelled","params":{"requestId":1}}))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    timeout(Duration::from_secs(3), ta.cancelled())
        .await
        .unwrap();
    assert!(!tb.is_cancelled());
    release.cancel();
    assert_eq!(a.await.unwrap().unwrap().status(), 200);
    let result = b.await.unwrap().unwrap().json::<Value>().await.unwrap();
    assert_eq!(result["result"]["content"][0]["text"], "ok");
    server.close().await.unwrap()
}
