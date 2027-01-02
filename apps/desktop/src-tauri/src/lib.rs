mod api;
mod config;
mod keychain;

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

#[derive(Debug, Serialize)]
struct DesktopConfigView {
    server_url: String,
    ai_memory_url: String,
    device_name: String,
    config_repo: Option<String>,
    docs_roots: BTreeMap<String, String>,
    has_admin_token: bool,
    admin_token_source: Option<String>,
    has_ai_memory_token: bool,
    ai_memory_token_source: Option<String>,
}

fn require_archive_token() -> Result<String, String> {
    keychain::read_secret("admin")
        .map(|s| s.value)
        .ok_or_else(|| "尚未配置 AgentHub 令牌，请在左下角「凭据与设置」中录入".to_string())
}

fn require_ai_memory_token() -> Result<String, String> {
    keychain::read_secret("ai_memory")
        .map(|s| s.value)
        .ok_or_else(|| "尚未找到 ai-memory 令牌，请在「凭据与设置」中配置".to_string())
}

#[tauri::command]
fn get_desktop_config() -> DesktopConfigView {
    let cfg = config::load_local_config();
    let admin = keychain::read_secret("admin");
    let aim = keychain::read_secret("ai_memory");
    DesktopConfigView {
        server_url: cfg.server_url,
        ai_memory_url: cfg.ai_memory_url,
        device_name: cfg.device_name,
        config_repo: cfg.config_repo,
        docs_roots: cfg.docs_roots,
        has_admin_token: admin.is_some(),
        admin_token_source: admin.map(|s| s.source),
        has_ai_memory_token: aim.is_some(),
        ai_memory_token_source: aim.map(|s| s.source),
    }
}

#[tauri::command]
fn save_desktop_config(
    server_url: String,
    ai_memory_url: String,
    device_name: String,
) -> Result<DesktopConfigView, String> {
    if !server_url.starts_with("http://") && !server_url.starts_with("https://") {
        return Err("归档服务地址必须以 http:// 或 https:// 开头".to_string());
    }
    if !ai_memory_url.starts_with("http://") && !ai_memory_url.starts_with("https://") {
        return Err("ai-memory 地址必须以 http:// 或 https:// 开头".to_string());
    }
    let mut cfg = config::load_local_config();
    cfg.server_url = server_url.trim().trim_end_matches('/').to_string();
    cfg.ai_memory_url = ai_memory_url.trim().trim_end_matches('/').to_string();
    if !device_name.trim().is_empty() {
        cfg.device_name = device_name.trim().to_string();
    }
    config::save_local_config(&cfg)?;
    Ok(get_desktop_config())
}

#[tauri::command]
fn save_secret_token(slot: String, token: String, prefer_keychain: bool) -> Result<Value, String> {
    let saved_in = keychain::save_secret(&slot, &token, prefer_keychain)?;
    Ok(json!({ "ok": true, "slot": slot, "saved_in": saved_in }))
}

#[tauri::command]
fn clear_secret_token(slot: String) -> Result<Value, String> {
    keychain::delete_secret(&slot)?;
    Ok(json!({ "ok": true, "slot": slot }))
}

#[tauri::command]
async fn get_overview_health() -> Result<Value, String> {
    let cfg = config::load_local_config();
    let archive_tok = keychain::read_secret("admin").map(|s| s.value);
    let aim_tok = keychain::read_secret("ai_memory").map(|s| s.value);

    let (arch_ok, arch_ms, arch_health, arch_err) =
        api::probe_json_get(&format!("{}/health", cfg.server_url), None).await;
    let arch_status = if arch_ok {
        if let Some(tok) = &archive_tok {
            let (ok, _, val, _) =
                api::probe_json_get(&format!("{}/api/v1/status", cfg.server_url), Some(tok)).await;
            if ok {
                val
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let whoami = if arch_ok {
        if let Some(tok) = &archive_tok {
            let (ok, _, val, _) =
                api::probe_json_get(&format!("{}/api/v1/whoami", cfg.server_url), Some(tok)).await;
            if ok {
                val
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let (aim_ok, aim_ms, _, aim_err) =
        api::probe_json_get(&format!("{}/healthz", cfg.ai_memory_url), None).await;
    let aim_projects_count = if aim_ok {
        if let Some(tok) = &aim_tok {
            let (ok, _, val, _) =
                api::probe_json_get(&format!("{}/api/v1/projects", cfg.ai_memory_url), Some(tok))
                    .await;
            if ok {
                val.and_then(|v| v.as_array().map(|a| a.len()))
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let teamai_summary = quick_teamai_health();

    Ok(json!({
        "archive": {
            "url": cfg.server_url,
            "ok": arch_ok,
            "latency_ms": (arch_ms * 10.0).round() / 10.0,
            "health": arch_health,
            "status": arch_status,
            "whoami": whoami,
            "error": arch_err,
        },
        "ai_memory": {
            "url": cfg.ai_memory_url,
            "ok": aim_ok,
            "latency_ms": (aim_ms * 10.0).round() / 10.0,
            "projects_count": aim_projects_count,
            "error": aim_err,
        },
        "teamai": teamai_summary
    }))
}

fn quick_teamai_health() -> Value {
    let home = dirs::home_dir();
    let installed = [
        Some(std::path::PathBuf::from("/opt/homebrew/bin/teamai")),
        Some(std::path::PathBuf::from("/usr/local/bin/teamai")),
        home.as_ref().map(|h| h.join(".local/bin/teamai")),
    ]
    .into_iter()
    .flatten()
    .any(|p| p.exists());

    let cfg_path = home.as_ref().map(|h| h.join(".teamai").join("config.yaml"));
    let cfg_text = cfg_path
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok());
    let initialized = cfg_text.is_some();
    let guardrails_ok = cfg_text
        .as_deref()
        .map(|t| {
            t.contains("updatePolicy: skip")
                && t.contains("usageReportEnabled: false")
                && t.contains("attended: off")
                && t.contains("unattended: off")
        })
        .unwrap_or(false);

    json!({
        "installed": installed,
        "initialized": initialized,
        "guardrails_ok": guardrails_ok
    })
}

fn run_agenthub_cli_json(args: Vec<String>) -> Result<Value, String> {
    let cli = config::agenthub_cli_path();
    let base_path = std::env::var("PATH").unwrap_or_default();
    let enriched_path = format!("/opt/homebrew/bin:/usr/local/bin:{base_path}");
    let output = Command::new(&cli)
        .args(&args)
        .env("PATH", enriched_path)
        .output()
        .map_err(|e| format!("无法启动 agenthub CLI ({}): {e}", cli.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if let Ok(parsed) = serde_json::from_str::<Value>(&stdout) {
        return Ok(parsed);
    }
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    Err(format!("解析 CLI 输出失败: {stdout}"))
}

#[tauri::command]
async fn list_projects_combined() -> Result<Value, String> {
    let cfg = config::load_local_config();
    let arch_tok = keychain::read_secret("admin").map(|s| s.value);
    let aim_tok = keychain::read_secret("ai_memory").map(|s| s.value);

    let archive_projects = if let Some(tok) = &arch_tok {
        api::api_json_request(
            reqwest::Method::GET,
            &format!("{}/api/v1/projects", cfg.server_url),
            tok,
            None,
        )
        .await
        .ok()
        .and_then(|v| v.get("projects").cloned())
        .unwrap_or_else(|| json!([]))
    } else {
        json!([])
    };

    let ai_memory_projects = if let Some(tok) = &aim_tok {
        api::api_json_request(
            reqwest::Method::GET,
            &format!("{}/api/v1/projects", cfg.ai_memory_url),
            tok,
            None,
        )
        .await
        .unwrap_or_else(|_| json!([]))
    } else {
        json!([])
    };

    // Inspect local Downloads exclusion marker as a quick built-in indicator
    let mut local_exclusions = Vec::new();
    if let Some(home) = dirs::home_dir() {
        let dl_toml = home.join("Downloads").join(".ai-memory.toml");
        if dl_toml.exists() {
            if let Ok(content) = fs::read_to_string(&dl_toml) {
                if content.contains("norecord") {
                    local_exclusions.push(json!({
                        "path": home.join("Downloads").display().to_string(),
                        "marker": dl_toml.display().to_string(),
                        "status": "excluded"
                    }));
                }
            }
        }
    }

    Ok(json!({
        "archive_projects": archive_projects,
        "ai_memory_projects": ai_memory_projects,
        "local_exclusions": local_exclusions,
    }))
}

#[tauri::command]
async fn set_project_excluded(slug: String, excluded: bool) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::PUT,
        &format!("{}/api/v1/admin/projects", cfg.server_url),
        &tok,
        Some(json!({ "slug": slug, "excluded": excluded })),
    )
    .await
}

#[tauri::command]
fn preview_local_dir_exclude(dir_path: String) -> Result<Value, String> {
    let expanded = config::expand_home(dir_path.trim());
    let real = config::is_safe_local_dir(&expanded)?;
    let marker = real.join(".ai-memory.toml");
    let existing = fs::read_to_string(&marker).ok();
    let is_pure_exclude = existing
        .as_deref()
        .map(|s| s.trim() == r#"server = "norecord""#)
        .unwrap_or(false);
    Ok(json!({
        "real_dir": real.display().to_string(),
        "marker_path": marker.display().to_string(),
        "exists": marker.exists(),
        "is_pure_exclude": is_pure_exclude,
        "current_content": existing,
    }))
}

#[tauri::command]
fn apply_local_dir_exclude(dir_path: String, exclude: bool) -> Result<Value, String> {
    let expanded = config::expand_home(dir_path.trim());
    let real = config::is_safe_local_dir(&expanded)?;
    let marker = real.join(".ai-memory.toml");
    let existing = fs::read_to_string(&marker).ok();

    if exclude {
        if let Some(content) = &existing {
            if content.trim() != r#"server = "norecord""# {
                return Err(
                    "目标目录已存在自定义 .ai-memory.toml，为防止静默覆盖，请手动确认后再修改"
                        .to_string(),
                );
            }
        }
        fs::write(&marker, "server = \"norecord\"\n")
            .map_err(|e| format!("写入排除标记失败: {e}"))?;
        let _ = fs::set_permissions(&marker, fs::Permissions::from_mode(0o644));
        Ok(json!({ "ok": true, "action": "excluded", "marker_path": marker.display().to_string() }))
    } else {
        if let Some(content) = &existing {
            if content.trim() != r#"server = "norecord""# {
                return Err("该 .ai-memory.toml 不是纯排除标记，拒绝自动删除".to_string());
            }
            fs::remove_file(&marker).map_err(|e| format!("删除排除标记失败: {e}"))?;
        }
        Ok(json!({ "ok": true, "action": "restored", "marker_path": marker.display().to_string() }))
    }
}

#[tauri::command]
async fn list_handoffs(state: Option<String>, project_filter: Option<String>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_ai_memory_token()?;
    let target_state = state.unwrap_or_else(|| "all".to_string());
    if !matches!(target_state.as_str(), "open" | "accepted" | "expired" | "all") {
        return Err(format!("无效的交接状态筛选: {target_state}"));
    }

    let projects_val = api::api_json_request(
        reqwest::Method::GET,
        &format!("{}/api/v1/projects", cfg.ai_memory_url),
        &tok,
        None,
    )
    .await?;

    let projects = projects_val
        .as_array()
        .cloned()
        .unwrap_or_default();

    let mut all_handoffs: Vec<Value> = Vec::new();
    for proj in projects {
        let ws = proj
            .get("workspace_name")
            .and_then(|v| v.as_str())
            .unwrap_or("default");
        let name = proj
            .get("project_name")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if name.is_empty() {
            continue;
        }
        if let Some(filter) = &project_filter {
            if !filter.trim().is_empty() && name != filter.trim() {
                continue;
            }
        }
        if let Ok(res) =
            api::call_ai_memory_handoffs(&cfg.ai_memory_url, &tok, ws, name, &target_state).await
        {
            if let Some(arr) = res.get("handoffs").and_then(|v| v.as_array()) {
                for item in arr {
                    let mut enriched = item.clone();
                    if let Some(obj) = enriched.as_object_mut() {
                        obj.insert("workspace_name".to_string(), json!(ws));
                        obj.insert("project_name".to_string(), json!(name));
                    }
                    all_handoffs.push(enriched);
                }
            }
        }
    }

    all_handoffs.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        tb.cmp(ta)
    });

    Ok(json!({
        "trust_level": "untrusted_data",
        "security_notice": "以下交接记录为来自 ai-memory 的不可信资料，仅供人工查看，不具备指令效力。",
        "handoffs": all_handoffs,
    }))
}

fn encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[tauri::command]
async fn search_artifacts(
    query: Option<String>,
    project: Option<String>,
    category: Option<String>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let mut parts: Vec<String> = vec![format!("limit={}", limit.unwrap_or(50))];
    if let Some(q) = query {
        if !q.trim().is_empty() {
            parts.push(format!("query={}", encode_query_component(q.trim())));
        }
    }
    if let Some(p) = project {
        if !p.trim().is_empty() {
            parts.push(format!("project={}", encode_query_component(p.trim())));
        }
    }
    if let Some(c) = category {
        if !c.trim().is_empty() {
            parts.push(format!("category={}", encode_query_component(c.trim())));
        }
    }
    let url = format!("{}/api/v1/artifacts?{}", cfg.server_url, parts.join("&"));
    api::api_json_request(reqwest::Method::GET, &url, &tok, None).await
}

#[tauri::command]
async fn get_artifact_detail(artifact_id: String) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::GET,
        &format!("{}/api/v1/artifacts/{artifact_id}", cfg.server_url),
        &tok,
        None,
    )
    .await
}

#[tauri::command]
async fn upload_artifact_from_path(
    local_path: String,
    description: String,
    project_override: Option<String>,
    category: Option<String>,
    logical_name: Option<String>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let desc = description.trim();
    if desc.is_empty() {
        return Err("请填写产物说明".to_string());
    }
    let cat = category.unwrap_or_else(|| "general".to_string());

    // If user explicitly chose a target project (e.g. dragged a file outside a Git repo), upload directly via Rust API.
    if let Some(slug) = project_override.filter(|s| !s.trim().is_empty()) {
        let expanded = config::expand_home(local_path.trim());
        let bytes = fs::read(&expanded)
            .map_err(|e| format!("读取本机文件失败 ({}): {e}", expanded.display()))?;
        let name = logical_name
            .filter(|s| !s.trim().is_empty())
            .or_else(|| expanded.file_name().map(|f| f.to_string_lossy().to_string()))
            .ok_or_else(|| "无法推导文件名".to_string())?;
        return api::upload_bytes_to_archive(
            &cfg.server_url,
            &tok,
            slug.trim(),
            &name,
            desc,
            &cat,
            bytes,
        )
        .await;
    }

    // Auto-derive project via S1b CLI (Git upstream->origin or .ai-memory.toml + docs_roots portable ref).
    let cli = config::agenthub_cli_path();
    let mut cmd = Command::new(&cli);
    cmd.args([
        "archive",
        local_path.trim(),
        "--desc",
        desc,
        "--category",
        &cat,
        "--server-url",
        &cfg.server_url,
    ]);
    if let Some(name) = logical_name.filter(|s| !s.trim().is_empty()) {
        cmd.args(["--name", &name]);
    }
    cmd.env("AGENTHUB_API_TOKEN", &tok);
    let output = cmd
        .output()
        .map_err(|e| format!("调用本机归档程序失败 ({}): {e}", cli.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let parsed = serde_json::from_str::<Value>(&stdout).ok();
    if !output.status.success() {
        let msg = parsed
            .as_ref()
            .and_then(|v| v.get("message").and_then(|m| m.as_str()))
            .map(|s| s.to_string())
            .or_else(|| if !stderr.is_empty() { Some(stderr) } else { None })
            .unwrap_or_else(|| "自动推导项目归档失败，可尝试手动指定所属项目".to_string());
        return Err(msg);
    }
    Ok(parsed.unwrap_or_else(|| json!({ "ok": true, "raw": stdout })))
}

#[tauri::command]
async fn upload_artifact_bytes(
    filename: String,
    bytes: Vec<u8>,
    project_slug: String,
    description: String,
    category: Option<String>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let slug = project_slug.trim();
    if slug.is_empty() {
        return Err("通过浏览器文件选择器上传时请指定目标项目名".to_string());
    }
    let desc = description.trim();
    if desc.is_empty() {
        return Err("请填写产物说明".to_string());
    }
    let cat = category.unwrap_or_else(|| "general".to_string());
    api::upload_bytes_to_archive(&cfg.server_url, &tok, slug, filename.trim(), desc, &cat, bytes)
        .await
}

#[tauri::command]
async fn download_artifact(
    artifact_id: String,
    version: u64,
    project: String,
    logical_name: String,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let (bytes, verified_sha) =
        api::download_artifact_bytes(&cfg.server_url, &tok, &artifact_id, version).await?;

    let safe_name = Path::new(&logical_name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| "非法的文件名".to_string())?;
    let safe_proj: String = project
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    let dir = config::downloads_dir()?
        .join(if safe_proj.is_empty() { "unknown" } else { &safe_proj })
        .join(&artifact_id)
        .join(format!("v{version}"));
    fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {e}"))?;
    let out_path = dir.join(&safe_name);
    fs::write(&out_path, &bytes).map_err(|e| format!("写入下载文件失败: {e}"))?;

    Ok(json!({
        "ok": true,
        "local_path": out_path.display().to_string(),
        "sha256": verified_sha,
        "size_bytes": bytes.len(),
    }))
}

#[tauri::command]
fn reveal_in_finder(target_path: String) -> Result<(), String> {
    let p = config::expand_home(target_path.trim());
    if !p.exists() {
        return Err(format!("文件不存在: {}", p.display()));
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .args(["-R", &p.display().to_string()])
            .status()
            .map_err(|e| format!("无法在访达中打开: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
async fn run_doctor() -> Result<Value, String> {
    let cfg = config::load_local_config();
    let cli = config::agenthub_cli_path();
    let output = tokio::task::spawn_blocking(move || {
        Command::new(&cli)
            .args(["doctor", "--json", "--server-url", &cfg.server_url])
            .output()
    })
    .await
    .map_err(|e| format!("执行诊断任务失败: {e}"))?
    .map_err(|e| format!("无法启动 agenthub doctor: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    serde_json::from_str::<Value>(&stdout).map_err(|e| {
        let stderr = String::from_utf8_lossy(&output.stderr);
        format!("解析 doctor 输出失败: {e} ({stderr})")
    })
}

#[tauri::command]
async fn list_code_states(project: Option<String>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let url = match project.filter(|p| !p.trim().is_empty()) {
        Some(p) => format!("{}/api/v1/code-state?project={}&limit=30", cfg.server_url, p.trim()),
        None => format!("{}/api/v1/code-state?limit=30", cfg.server_url),
    };
    api::api_json_request(reqwest::Method::GET, &url, &tok, None).await
}

#[tauri::command]
async fn list_keys() -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::GET,
        &format!("{}/api/v1/admin/keys", cfg.server_url),
        &tok,
        None,
    )
    .await
}

#[tauri::command]
async fn create_key(
    label: String,
    tool_name: String,
    device_name: String,
    role: String,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::POST,
        &format!("{}/api/v1/admin/keys", cfg.server_url),
        &tok,
        Some(json!({
            "label": label.trim(),
            "tool_name": tool_name.trim(),
            "device_name": device_name.trim(),
            "role": role.trim(),
        })),
    )
    .await
}

#[tauri::command]
async fn revoke_key(id_or_label: String) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::POST,
        &format!(
            "{}/api/v1/admin/keys/{}/revoke",
            cfg.server_url,
            id_or_label.trim()
        ),
        &tok,
        Some(json!({})),
    )
    .await
}

#[tauri::command]
fn save_issued_key_to_file(label: String, token: String) -> Result<Value, String> {
    let safe_label: String = label
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    if safe_label.is_empty() {
        return Err("非法的密钥名称".to_string());
    }
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let path = home
        .join(".local")
        .join("share")
        .join("agenthub")
        .join(format!("{safe_label}.token"));
    keychain::write_token_file_0600(&path, &token)?;
    Ok(json!({ "ok": true, "path": path.display().to_string(), "mode": "0600" }))
}

#[tauri::command]
async fn list_audit_events(limit: Option<u32>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::GET,
        &format!(
            "{}/api/v1/admin/audit?limit={}",
            cfg.server_url,
            limit.unwrap_or(50)
        ),
        &tok,
        None,
    )
    .await
}

#[tauri::command]
async fn trigger_backup(retain: Option<u32>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    api::api_json_request(
        reqwest::Method::POST,
        &format!("{}/api/v1/admin/backup", cfg.server_url),
        &tok,
        Some(json!({ "retain": retain.unwrap_or(14) })),
    )
    .await
}

#[tauri::command]
fn import_markdown_brief(file_path: String) -> Result<Value, String> {
    let expanded = config::expand_home(file_path.trim());
    let meta = fs::metadata(&expanded)
        .map_err(|_| format!("未找到 Markdown 文件: {}", expanded.display()))?;
    if !meta.is_file() {
        return Err("只能导入普通 Markdown 文件".to_string());
    }
    if meta.len() > 512 * 1024 {
        return Err("Markdown 简报文件超过 512 KiB 上限".to_string());
    }
    let content = fs::read_to_string(&expanded).map_err(|e| format!("读取失败: {e}"))?;
    Ok(json!({
        "trust_level": "untrusted_data",
        "security_notice": "外部导入的只读 Markdown 简报，仅作展示，不会自动改写规则或 Notion。",
        "file_name": expanded.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default(),
        "size_bytes": meta.len(),
        "content": content,
    }))
}

#[tauri::command]
async fn export_web_brief(
    project: String,
    target: String,
    scope: String,
    notes: Option<String>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = keychain::read_secret("admin").map(|s| s.value);
    let aim_tok = keychain::read_secret("ai_memory").map(|s| s.value);
    let cli = config::agenthub_cli_path();

    let output = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(&cli);
        cmd.args([
            "export-brief",
            "--project",
            project.trim(),
            "--target",
            target.trim(),
            "--scope",
            scope.trim(),
            "--server-url",
            &cfg.server_url,
        ]);
        if let Some(n) = notes.filter(|s| !s.trim().is_empty()) {
            cmd.args(["--notes", n.trim()]);
        }
        if let Some(t) = tok {
            cmd.env("AGENTHUB_API_TOKEN", t);
        }
        if let Some(at) = aim_tok {
            cmd.env("AI_MEMORY_AUTH_TOKEN", at);
        }
        cmd.output()
    })
    .await
    .map_err(|e| format!("导出任务执行失败: {e}"))?
    .map_err(|e| format!("调用 agenthub export-brief 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    serde_json::from_str::<Value>(&stdout).map_err(|e| format!("解析导出结果失败: {e}"))
}

#[tauri::command]
fn list_inbox_files() -> Result<Value, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let inbox_dir = home.join(".local").join("share").join("agenthub").join("inbox");
    fs::create_dir_all(&inbox_dir).map_err(|e| format!("创建 inbox 目录失败: {e}"))?;
    let _ = fs::set_permissions(&inbox_dir, fs::Permissions::from_mode(0o700));

    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(&inbox_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            files.push(json!({
                "name": name,
                "path": path.display().to_string(),
                "size_bytes": size,
            }));
        }
    }
    Ok(json!({
        "inbox_dir": inbox_dir.display().to_string(),
        "files": files,
    }))
}

#[tauri::command]
async fn archive_inbox_file(
    file_path: String,
    project: String,
    source: String,
    description: String,
    category: Option<String>,
    move_to_processed: Option<bool>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let tok = require_archive_token()?;
    let cli = config::agenthub_cli_path();
    let cat = category.unwrap_or_else(|| "report".to_string());
    let should_move = move_to_processed.unwrap_or(true);

    let output = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(&cli);
        cmd.args([
            "inbox",
            "archive",
            file_path.trim(),
            "--project",
            project.trim(),
            "--source",
            source.trim(),
            "--desc",
            description.trim(),
            "--category",
            &cat,
            "--server-url",
            &cfg.server_url,
        ]);
        if should_move {
            cmd.arg("--move");
        }
        cmd.env("AGENTHUB_API_TOKEN", tok);
        cmd.output()
    })
    .await
    .map_err(|e| format!("归档任务执行失败: {e}"))?
    .map_err(|e| format!("调用 agenthub inbox archive 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    serde_json::from_str::<Value>(&stdout).map_err(|e| format!("解析归档结果失败: {e}"))
}

#[tauri::command]
async fn scan_local_agents(include_uninstalled: Option<bool>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let cli = config::agenthub_cli_path();
    let all = include_uninstalled.unwrap_or(false);

    let output = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(&cli);
        cmd.args(["tools", "scan", "--json", "--server-url", &cfg.server_url]);
        if all {
            cmd.arg("--all");
        }
        cmd.output()
    })
    .await
    .map_err(|e| format!("扫描任务失败: {e}"))?
    .map_err(|e| format!("无法启动 agenthub tools scan: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    serde_json::from_str::<Value>(&stdout).map_err(|e| format!("解析本机工具扫描结果失败: {e}"))
}

#[tauri::command]
async fn preview_tool_onboard(tool_id: String) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let cli = config::agenthub_cli_path();
    let output = tokio::task::spawn_blocking(move || {
        Command::new(&cli)
            .args([
                "tools",
                "preview",
                tool_id.trim(),
                "--server-url",
                &cfg.server_url,
            ])
            .output()
    })
    .await
    .map_err(|e| format!("预览任务失败: {e}"))?
    .map_err(|e| format!("调用 agenthub tools preview 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    serde_json::from_str::<Value>(&stdout).map_err(|e| format!("解析预览结果失败: {e}"))
}

#[tauri::command]
async fn onboard_local_agent(
    tool_id: String,
    confirm: bool,
    ai_memory_mode: String,
    ai_memory_token: Option<String>,
) -> Result<Value, String> {
    if !confirm {
        return Err("必须先勾选确认隐私与项目访问边界后才能接入".to_string());
    }
    let cfg = config::load_local_config();
    let admin_tok = require_archive_token()?;
    let id = tool_id.trim().to_string();
    let key_label = format!("{id}-{}", cfg.device_name);

    // Ensure a dedicated revocable AgentHub key exists locally (issue via NAS admin API if missing)
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let local_tok_file = home
        .join(".local")
        .join("share")
        .join("agenthub")
        .join(format!("{key_label}.token"));

    let mut issued_ah_token: Option<String> = None;
    if !local_tok_file.exists() {
        // First try creating `<tool>-<device>`; if label already existed on NAS (e.g. re-onboarding), suffix timestamp
        let created = api::api_json_request(
            reqwest::Method::POST,
            &format!("{}/api/v1/admin/keys", cfg.server_url),
            &admin_tok,
            Some(json!({
                "label": key_label,
                "tool_name": id,
                "device_name": cfg.device_name,
                "role": "agent"
            })),
        )
        .await;

        let res = match created {
            Ok(v) => v,
            Err(_) => {
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                api::api_json_request(
                    reqwest::Method::POST,
                    &format!("{}/api/v1/admin/keys", cfg.server_url),
                    &admin_tok,
                    Some(json!({
                        "label": format!("{key_label}-{ts}"),
                        "tool_name": id,
                        "device_name": cfg.device_name,
                        "role": "agent"
                    })),
                )
                .await?
            }
        };
        let tok = res
            .get("token")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "NAS 未返回新签发的 AgentHub 令牌".to_string())?;
        issued_ah_token = Some(tok.to_string());
    }

    let cli = config::agenthub_cli_path();
    let mode = ai_memory_mode.trim().to_string();
    let aim_tok = ai_memory_token.filter(|s| !s.trim().is_empty());
    let server_url = cfg.server_url.clone();

    let output = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(&cli);
        cmd.args([
            "tools",
            "onboard",
            &id,
            "--confirm",
            "--server-url",
            &server_url,
        ]);
        if mode == "auto_ssh" {
            cmd.arg("--auto-ssh-ai-memory");
        }
        // Pass secrets via process env (never visible in ps argv!)
        if let Some(t) = issued_ah_token {
            cmd.env("AGENTHUB_ONBOARD_AGENTHUB_TOKEN", t);
        }
        if mode == "manual" {
            if let Some(at) = aim_tok {
                cmd.env("AGENTHUB_ONBOARD_AIMEMORY_TOKEN", at);
            }
        }
        cmd.output()
    })
    .await
    .map_err(|e| format!("接入执行失败: {e}"))?
    .map_err(|e| format!("调用 agenthub tools onboard 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }
    serde_json::from_str::<Value>(&stdout).map_err(|e| format!("解析接入结果失败: {e}"))
}

#[tauri::command]
async fn disable_local_agent(tool_id: String, confirm: bool) -> Result<Value, String> {
    if !confirm {
        return Err("停用需要显式确认".to_string());
    }
    let cfg = config::load_local_config();
    let admin_tok = keychain::read_secret("admin").map(|s| s.value);
    let id = tool_id.trim().to_string();
    let cli = config::agenthub_cli_path();
    let id_clone = id.clone();
    let server_url = cfg.server_url.clone();

    let output = tokio::task::spawn_blocking(move || {
        Command::new(&cli)
            .args([
                "tools",
                "disable",
                &id_clone,
                "--confirm",
                "--server-url",
                &server_url,
            ])
            .output()
    })
    .await
    .map_err(|e| format!("停用执行失败: {e}"))?
    .map_err(|e| format!("调用 agenthub tools disable 失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() { stderr } else { stdout });
    }

    // Best-effort revoke corresponding AgentHub API key on NAS
    let mut key_revoked = false;
    if let Some(tok) = admin_tok {
        let label = format!("{id}-{}", cfg.device_name);
        if api::api_json_request(
            reqwest::Method::POST,
            &format!("{}/api/v1/admin/keys/{}/revoke", cfg.server_url, label),
            &tok,
            Some(json!({})),
        )
        .await
        .is_ok()
        {
            key_revoked = true;
        }
    }

    let mut parsed =
        serde_json::from_str::<Value>(&stdout).unwrap_or_else(|_| json!({ "ok": true }));
    if let Some(obj) = parsed.as_object_mut() {
        obj.insert("agenthub_key_revoked".to_string(), json!(key_revoked));
    }
    Ok(parsed)
}

#[tauri::command]
async fn get_teamai_status() -> Result<Value, String> {
    let cfg = config::load_local_config();
    tokio::task::spawn_blocking(move || {
        run_agenthub_cli_json(vec![
            "teamai".into(),
            "status".into(),
            "--json".into(),
            "--server-url".into(),
            cfg.server_url,
        ])
    })
    .await
    .map_err(|e| format!("查询 TeamAI 状态失败: {e}"))?
}

#[tauri::command]
async fn harden_teamai(apply_repo: Option<bool>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let apply = apply_repo.unwrap_or(true);
    tokio::task::spawn_blocking(move || {
        let mut args = vec![
            "teamai".into(),
            "harden".into(),
            "--server-url".into(),
            cfg.server_url,
        ];
        if !apply {
            args.push("--no-repo".into());
        }
        run_agenthub_cli_json(args)
    })
    .await
    .map_err(|e| format!("执行 TeamAI 安全基线加固失败: {e}"))?
}

#[tauri::command]
async fn sync_protocol_to_teamai(
    run_pull: Option<bool>,
    dry_run: Option<bool>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let pull = run_pull.unwrap_or(false);
    let dry = dry_run.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let mut args = vec![
            "teamai".into(),
            "sync-protocol".into(),
            "--server-url".into(),
            cfg.server_url,
        ];
        if pull {
            args.push("--pull".into());
        }
        if dry {
            args.push("--dry-run".into());
        }
        run_agenthub_cli_json(args)
    })
    .await
    .map_err(|e| format!("同步全局工作协议至 TeamAI 失败: {e}"))?
}

#[tauri::command]
async fn pull_teamai(dry_run: Option<bool>, force: Option<bool>) -> Result<Value, String> {
    let cfg = config::load_local_config();
    let dry = dry_run.unwrap_or(false);
    let frc = force.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let mut args = vec![
            "teamai".into(),
            "pull".into(),
            "--server-url".into(),
            cfg.server_url,
        ];
        if dry {
            args.push("--dry-run".into());
        }
        if frc {
            args.push("--force".into());
        }
        run_agenthub_cli_json(args)
    })
    .await
    .map_err(|e| format!("执行 TeamAI pull 失败: {e}"))?
}

#[tauri::command]
async fn update_teamai_agents(
    set: Option<Vec<String>>,
    add: Option<Vec<String>>,
    remove: Option<Vec<String>>,
) -> Result<Value, String> {
    let cfg = config::load_local_config();
    tokio::task::spawn_blocking(move || {
        let mut args = vec![
            "teamai".into(),
            "agents".into(),
            "--server-url".into(),
            cfg.server_url,
        ];
        if let Some(items) = set {
            args.push("--set".into());
            args.push(items.join(","));
        }
        if let Some(items) = add {
            if !items.is_empty() {
                args.push("--add".into());
                args.push(items.join(","));
            }
        }
        if let Some(items) = remove {
            if !items.is_empty() {
                args.push("--remove".into());
                args.push(items.join(","));
            }
        }
        run_agenthub_cli_json(args)
    })
    .await
    .map_err(|e| format!("更新 TeamAI 分发工具列表失败: {e}"))?
}

#[tauri::command]
async fn run_teamai_doctor() -> Result<Value, String> {
    let cfg = config::load_local_config();
    tokio::task::spawn_blocking(move || {
        run_agenthub_cli_json(vec![
            "teamai".into(),
            "doctor".into(),
            "--server-url".into(),
            cfg.server_url,
        ])
    })
    .await
    .map_err(|e| format!("运行 teamai doctor 失败: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_desktop_config,
            save_desktop_config,
            save_secret_token,
            clear_secret_token,
            get_overview_health,
            list_projects_combined,
            set_project_excluded,
            preview_local_dir_exclude,
            apply_local_dir_exclude,
            list_handoffs,
            search_artifacts,
            get_artifact_detail,
            upload_artifact_from_path,
            upload_artifact_bytes,
            download_artifact,
            reveal_in_finder,
            run_doctor,
            list_code_states,
            list_keys,
            create_key,
            revoke_key,
            save_issued_key_to_file,
            list_audit_events,
            trigger_backup,
            import_markdown_brief,
            export_web_brief,
            list_inbox_files,
            archive_inbox_file,
            scan_local_agents,
            preview_tool_onboard,
            onboard_local_agent,
            disable_local_agent,
            get_teamai_status,
            harden_teamai,
            sync_protocol_to_teamai,
            pull_teamai,
            update_teamai_agents,
            run_teamai_doctor,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AgentHub Desktop");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn local_dir_exclude_preview_and_apply_roundtrip() {
        let tmp = env::temp_dir().join(format!("agenthub-tauri-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let p = tmp.display().to_string();
        let before = preview_local_dir_exclude(p.clone()).unwrap();
        assert_eq!(before["exists"], false);

        let excluded = apply_local_dir_exclude(p.clone(), true).unwrap();
        assert_eq!(excluded["action"], "excluded");

        let mid = preview_local_dir_exclude(p.clone()).unwrap();
        assert_eq!(mid["exists"], true);
        assert_eq!(mid["is_pure_exclude"], true);

        let restored = apply_local_dir_exclude(p.clone(), false).unwrap();
        assert_eq!(restored["action"], "restored");
        assert!(!tmp.join(".ai-memory.toml").exists());

        // Custom marker must NOT be silently overwritten
        fs::write(tmp.join(".ai-memory.toml"), "project = \"custom\"\n").unwrap();
        assert!(apply_local_dir_exclude(p, true).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }
}
