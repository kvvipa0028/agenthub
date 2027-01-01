use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalConfig {
    pub server_url: String,
    pub ai_memory_url: String,
    pub device_name: String,
    pub key_file: Option<String>,
    pub config_repo: Option<String>,
    pub nas_ssh_host: Option<String>,
    pub nas_ssh_port: Option<String>,
    pub docs_roots: BTreeMap<String, String>,
}

impl Default for LocalConfig {
    fn default() -> Self {
        Self {
            server_url: "http://127.0.0.1:8787".to_string(),
            ai_memory_url: "http://127.0.0.1:49374".to_string(),
            device_name: "macbook".to_string(),
            key_file: Some("~/.local/share/agenthub/cli-macbook.token".to_string()),
            config_repo: Some("~/.config/agenthub/config-repo".to_string()),
            nas_ssh_host: None,
            nas_ssh_port: None,
            docs_roots: BTreeMap::new(),
        }
    }
}

pub fn local_config_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    Ok(home.join(".config").join("agenthub").join("local.yaml"))
}

pub fn expand_home(input: &str) -> PathBuf {
    if let Some(home) = dirs::home_dir() {
        if input == "~" {
            return home;
        }
        if let Some(rest) = input.strip_prefix("~/") {
            return home.join(rest);
        }
    }
    PathBuf::from(input)
}

pub fn load_local_config() -> LocalConfig {
    let mut cfg = LocalConfig::default();
    let Ok(path) = local_config_path() else {
        return cfg;
    };
    let Ok(content) = fs::read_to_string(&path) else {
        return cfg;
    };

    let mut in_docs_roots = false;
    for raw_line in content.lines() {
        let line = strip_yaml_comment(raw_line);
        if line.trim().is_empty() {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        let trimmed = line.trim();
        if indent == 0 {
            in_docs_roots = false;
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim();
                let val = unquote(v.trim());
                match key {
                    "docs_roots" => in_docs_roots = true,
                    "server_url" if !val.is_empty() => {
                        cfg.server_url = val.trim_end_matches('/').to_string()
                    }
                    "ai_memory_url" if !val.is_empty() => {
                        cfg.ai_memory_url = val.trim_end_matches('/').to_string()
                    }
                    "device_name" if !val.is_empty() => cfg.device_name = val,
                    "key_file" if !val.is_empty() => cfg.key_file = Some(val),
                    "config_repo" if !val.is_empty() => cfg.config_repo = Some(val),
                    "nas_ssh_host" if !val.is_empty() => cfg.nas_ssh_host = Some(val),
                    "nas_ssh_port" if !val.is_empty() => cfg.nas_ssh_port = Some(val),
                    _ => {}
                }
            }
        } else if in_docs_roots {
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().to_string();
                let val = unquote(v.trim());
                if !key.is_empty() && !val.is_empty() {
                    cfg.docs_roots.insert(key, val);
                }
            }
        }
    }
    cfg
}

pub fn save_local_config(cfg: &LocalConfig) -> Result<(), String> {
    let path = local_config_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let mut lines = vec![
        "# AgentHub 本机配置（不提交到 Git 仓库）".to_string(),
        format!("server_url: {}", cfg.server_url.trim_end_matches('/')),
        format!("ai_memory_url: {}", cfg.ai_memory_url.trim_end_matches('/')),
        format!("device_name: {}", cfg.device_name.trim()),
    ];
    if let Some(kf) = &cfg.key_file {
        lines.push(format!("key_file: {kf}"));
    }
    if let Some(cr) = &cfg.config_repo {
        lines.push(format!("config_repo: {cr}"));
    }
    if let Some(sh) = &cfg.nas_ssh_host {
        lines.push(format!("nas_ssh_host: {sh}"));
    }
    if let Some(sp) = &cfg.nas_ssh_port {
        lines.push(format!("nas_ssh_port: {sp}"));
    }
    lines.push("docs_roots:".to_string());
    for (k, v) in &cfg.docs_roots {
        lines.push(format!("  {k}: {v}"));
    }
    let body = format!("{}\n", lines.join("\n"));
    fs::write(&path, body).map_err(|e| format!("写入 local.yaml 失败: {e}"))?;
    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    Ok(())
}

pub fn agenthub_cli_path() -> PathBuf {
    if let Some(home) = dirs::home_dir() {
        let p = home.join(".local").join("bin").join("agenthub");
        if p.exists() {
            return p;
        }
    }
    PathBuf::from("agenthub")
}

pub fn downloads_dir() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let dir = home
        .join(".local")
        .join("share")
        .join("agenthub")
        .join("downloads");
    fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {e}"))?;
    Ok(dir)
}

pub fn is_safe_local_dir(path: &Path) -> Result<PathBuf, String> {
    let real = fs::canonicalize(path).map_err(|_| format!("目录不存在: {}", path.display()))?;
    if !real.is_dir() {
        return Err("目标路径不是目录".to_string());
    }
    if let Some(home) = dirs::home_dir() {
        if let Ok(real_home) = fs::canonicalize(&home) {
            if real == real_home {
                return Err("禁止对用户主目录根部写入 .ai-memory.toml（V1.5 规则 6.2）".to_string());
            }
        }
    }
    let s = real.to_string_lossy();
    if s == "/" || s.starts_with("/System") || s.starts_with("/etc") || s.starts_with("/private/etc") {
        return Err("禁止修改系统目录".to_string());
    }
    Ok(real)
}

fn strip_yaml_comment(line: &str) -> &str {
    let mut quote: Option<char> = None;
    let bytes = line.as_bytes();
    for (i, ch) in line.char_indices() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == '#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            return &line[..i];
        }
    }
    line
}

fn unquote(s: &str) -> String {
    if (s.starts_with('"') && s.ends_with('"') || s.starts_with('\'') && s.ends_with('\''))
        && s.len() >= 2
    {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}
