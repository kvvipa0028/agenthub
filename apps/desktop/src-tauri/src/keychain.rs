use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;

const SERVICE_NAME: &str = "com.agenthub.desktop";

#[derive(Debug, Clone)]
pub struct ResolvedSecret {
    pub value: String,
    pub source: String,
}

fn fallback_file(slot: &str) -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let name = match slot {
        "admin" => "desktop-admin.token",
        "ai_memory" => "desktop-ai-memory.token",
        _ => return Err(format!("未知凭据槽位: {slot}")),
    };
    Ok(home.join(".local").join("share").join("agenthub").join(name))
}

fn keychain_account(slot: &str) -> Result<&'static str, String> {
    match slot {
        "admin" => Ok("admin-token"),
        "ai_memory" => Ok("ai-memory-token"),
        _ => Err(format!("未知凭据槽位: {slot}")),
    }
}

/// Read a secret from macOS Keychain first, then fallback to 0600 local token files.
pub fn read_secret(slot: &str) -> Option<ResolvedSecret> {
    let account = keychain_account(slot).ok()?;

    // 1. Try macOS Keychain via /usr/bin/security
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", SERVICE_NAME, "-a", account, "-w"])
            .output()
        {
            if output.status.success() {
                let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !val.is_empty() {
                    return Some(ResolvedSecret {
                        value: val,
                        source: "macos_keychain".to_string(),
                    });
                }
            }
        }
    }

    // 2. Fallback to desktop 0600 file
    if let Ok(path) = fallback_file(slot) {
        if let Ok(raw) = fs::read_to_string(&path) {
            let val = raw.trim().to_string();
            if !val.is_empty() {
                return Some(ResolvedSecret {
                    value: val,
                    source: format!("file_0600:{}", path.display()),
                });
            }
        }
    }

    // 3. Secondary read-only fallbacks for existing S1a/S1b 0600 token files
    let home = dirs::home_dir()?;
    if slot == "ai_memory" {
        for sub in ["ai-memory-codex", "ai-memory-cursor"] {
            let p = home.join(".local").join("share").join(sub).join("auth-token");
            if let Ok(raw) = fs::read_to_string(&p) {
                let val = raw.trim().to_string();
                if !val.is_empty() {
                    return Some(ResolvedSecret {
                        value: val,
                        source: format!("ai_memory_file:{}", p.display()),
                    });
                }
            }
        }
    } else if slot == "admin" {
        let cli_tok = home
            .join(".local")
            .join("share")
            .join("agenthub")
            .join("cli-macbook.token");
        if let Ok(raw) = fs::read_to_string(&cli_tok) {
            let val = raw.trim().to_string();
            if !val.is_empty() {
                return Some(ResolvedSecret {
                    value: val,
                    source: format!("cli_readonly_fallback:{}", cli_tok.display()),
                });
            }
        }
    }

    None
}

/// Persist secret in macOS Keychain (preferred on S1c) with automatic 0600 file fallback.
pub fn save_secret(slot: &str, token: &str, prefer_keychain: bool) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.len() < 12 {
        return Err("令牌长度不足，拒绝保存".to_string());
    }
    let account = keychain_account(slot)?;

    #[cfg(target_os = "macos")]
    if prefer_keychain {
        let status = Command::new("/usr/bin/security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                SERVICE_NAME,
                "-a",
                account,
                "-w",
                trimmed,
            ])
            .status();
        if let Ok(st) = status {
            if st.success() {
                // Remove stale fallback file if migrating into Keychain
                if let Ok(p) = fallback_file(slot) {
                    let _ = fs::remove_file(p);
                }
                return Ok("macos_keychain".to_string());
            }
        }
    }

    let path = fallback_file(slot)?;
    write_token_file_0600(&path, trimmed)?;
    Ok(format!("file_0600:{}", path.display()))
}

pub fn delete_secret(slot: &str) -> Result<(), String> {
    let account = keychain_account(slot)?;
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-s", SERVICE_NAME, "-a", account])
            .output();
    }
    let path = fallback_file(slot)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("删除令牌文件失败: {e}"))?;
    }
    Ok(())
}

pub fn write_token_file_0600(path: &PathBuf, token: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    fs::write(path, format!("{}\n", token.trim())).map_err(|e| format!("写入令牌文件失败: {e}"))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("设置 0600 权限失败: {e}"))?;
    Ok(())
}
