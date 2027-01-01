use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

pub fn http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

pub async fn probe_json_get(url: &str, token: Option<&str>) -> (bool, f64, Option<Value>, Option<String>) {
    let Ok(client) = http_client(5) else {
        return (false, 0.0, None, Some("HTTP 客户端初始化失败".to_string()));
    };
    let start = Instant::now();
    let mut req = client.get(url);
    if let Some(tok) = token {
        req = req.bearer_auth(tok);
    }
    match req.send().await {
        Ok(resp) => {
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            let parsed = serde_json::from_str::<Value>(&text).ok();
            if status.is_success() {
                (true, ms, parsed, None)
            } else {
                let err = parsed
                    .as_ref()
                    .and_then(|v| v.pointer("/error/message").and_then(|m| m.as_str()))
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
                (false, ms, parsed, Some(err))
            }
        }
        Err(e) => (false, start.elapsed().as_secs_f64() * 1000.0, None, Some(format!("连接失败: {e}"))),
    }
}

pub async fn api_json_request(
    method: reqwest::Method,
    url: &str,
    token: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let client = http_client(15)?;
    let mut req = client.request(method, url).bearer_auth(token);
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req.send().await.map_err(|e| format!("无法连接到服务端 ({url}): {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({ "raw": text }));
    if !status.is_success() {
        let msg = parsed
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .or_else(|| parsed.get("error").and_then(|v| v.as_str()))
            .unwrap_or("服务端拒绝了请求");
        return Err(format!("HTTP {}: {}", status.as_u16(), msg));
    }
    Ok(parsed)
}

pub async fn upload_bytes_to_archive(
    server_url: &str,
    token: &str,
    project_slug: &str,
    logical_name: &str,
    description: &str,
    category: &str,
    bytes: Vec<u8>,
) -> Result<Value, String> {
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = hex::encode(hasher.finalize());

    let init_url = format!("{server_url}/api/v1/uploads/init");
    let init_body = json!({
        "project_slug": project_slug,
        "logical_name": logical_name,
        "description": description,
        "category": category,
        "expected_sha256": digest,
    });
    let init_res = api_json_request(reqwest::Method::POST, &init_url, token, Some(init_body)).await?;
    if init_res.get("already_committed").and_then(|v| v.as_bool()) == Some(true) {
        return Ok(init_res);
    }

    let upload_id = init_res
        .get("upload_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "服务端未返回 upload_id".to_string())?;

    let client = http_client(60)?;
    let put_url = format!("{server_url}/api/v1/uploads/{upload_id}");
    let put_resp = client
        .put(&put_url)
        .bearer_auth(token)
        .header("content-type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|e| format!("上传文件内容失败: {e}"))?;
    if !put_resp.status().is_success() {
        let code = put_resp.status().as_u16();
        let body_txt = put_resp.text().await.unwrap_or_default();
        return Err(format!("上传字节流失败 (HTTP {code}): {body_txt}"));
    }

    let commit_url = format!("{server_url}/api/v1/uploads/{upload_id}/commit");
    api_json_request(
        reqwest::Method::POST,
        &commit_url,
        token,
        Some(json!({ "sha256": digest })),
    )
    .await
}

pub async fn download_artifact_bytes(
    server_url: &str,
    token: &str,
    artifact_id: &str,
    version: u64,
) -> Result<(Vec<u8>, Option<String>), String> {
    let client = http_client(60)?;
    let url = format!("{server_url}/api/v1/artifacts/{artifact_id}/versions/{version}/download");
    let resp = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("下载产物失败: {e}"))?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("下载失败 (HTTP {code}): {body}"));
    }
    let header_sha = resp
        .headers()
        .get("x-agenthub-sha256")
        .and_then(|h| h.to_str().ok())
        .map(|s| s.to_string());
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取下载流失败: {e}"))?
        .to_vec();

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_sha = hex::encode(hasher.finalize());
    if let Some(expected) = &header_sha {
        if expected != &actual_sha {
            return Err(format!(
                "下载产物 SHA-256 校验失败: expected={expected}, actual={actual_sha}"
            ));
        }
    }
    Ok((bytes, Some(actual_sha)))
}

/// Query `ai-memory` read-only `/mcp` JSON-RPC endpoint (`memory_handoff_list`) without claiming handoffs.
pub async fn call_ai_memory_handoffs(
    ai_memory_url: &str,
    token: &str,
    workspace: &str,
    project: &str,
    state: &str,
) -> Result<Value, String> {
    let client = http_client(10)?;
    let url = format!("{ai_memory_url}/mcp");
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "memory_handoff_list",
            "arguments": {
                "workspace": workspace,
                "project": project,
                "state": state,
                "limit": 50
            }
        }
    });
    let resp = client
        .post(&url)
        .bearer_auth(token)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("查询 ai-memory 交接失败: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("ai-memory MCP 返回 HTTP {}", status.as_u16()));
    }
    let rpc: Value = serde_json::from_str(&text).map_err(|e| format!("解析 ai-memory 响应失败: {e}"))?;
    let inner_text = rpc
        .pointer("/result/content/0/text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "ai-memory 未返回有效交接内容".to_string())?;
    serde_json::from_str::<Value>(inner_text).map_err(|e| format!("解析交接 JSON 失败: {e}"))
}
