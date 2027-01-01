import { useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { DesktopConfigView } from "../lib/types";

export function SettingsModal(props: {
  config: DesktopConfigView;
  onClose: () => void;
  onUpdated: (next: DesktopConfigView) => void;
}) {
  const [serverUrl, setServerUrl] = useState(props.config.server_url);
  const [aiMemoryUrl, setAiMemoryUrl] = useState(props.config.ai_memory_url);
  const [deviceName, setDeviceName] = useState(props.config.device_name);
  const [adminToken, setAdminToken] = useState("");
  const [aiMemoryToken, setAiMemoryToken] = useState("");
  const [preferKeychain, setPreferKeychain] = useState(true);
  const [briefPath, setBriefPath] = useState("");
  const [briefPreview, setBriefPreview] = useState<{ file_name: string; content: string } | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function saveUrls() {
    setBusy(true);
    setMessage(null);
    try {
      const updated = await desktopApi.saveConfig(serverUrl, aiMemoryUrl, deviceName);
      props.onUpdated(updated);
      setMessage({ kind: "ok", text: "服务端地址与设备名已写入 ~/.config/agenthub/local.yaml" });
    } catch (e) {
      setMessage({ kind: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function saveToken(slot: "admin" | "ai_memory") {
    const raw = slot === "admin" ? adminToken : aiMemoryToken;
    if (!raw.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await desktopApi.saveSecretToken(slot, raw, preferKeychain);
      if (slot === "admin") setAdminToken("");
      else setAiMemoryToken("");
      const updated = await desktopApi.getConfig();
      props.onUpdated(updated);
      setMessage({
        kind: "ok",
        text: `已保存 ${slot === "admin" ? "AgentHub 桌面管理" : "ai-memory"} 令牌（存储位置：${res.saved_in}）`,
      });
    } catch (e) {
      setMessage({ kind: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function loadBrief() {
    if (!briefPath.trim()) return;
    setMessage(null);
    try {
      const res = await desktopApi.importMarkdownBrief(briefPath);
      setBriefPreview({ file_name: res.file_name, content: res.content });
    } catch (e) {
      setMessage({ kind: "error", text: String(e) });
    }
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>凭据、服务地址与只读简报</h2>
          <button type="button" className="btn btn-sm" onClick={props.onClose}>
            关闭
          </button>
        </div>

        {message && (
          <div className={`notice-bar ${message.kind === "ok" ? "notice-ok" : "notice-error"}`}>
            <span>{message.text}</span>
          </div>
        )}

        <div className="section-block">
          <h3 className="section-title" style={{ marginBottom: 8 }}>
            NAS 服务端地址
          </h3>
          <div className="form-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="field">
              <label>AgentHub 归档服务 URL</label>
              <input className="input mono" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} />
            </div>
            <div className="field">
              <label>ai-memory 服务 URL</label>
              <input className="input mono" value={aiMemoryUrl} onChange={(e) => setAiMemoryUrl(e.target.value)} />
            </div>
            <div className="field">
              <label>当前设备名</label>
              <input className="input" value={deviceName} onChange={(e) => setDeviceName(e.target.value)} />
            </div>
            <div>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={saveUrls}>
                保存连接配置
              </button>
            </div>
          </div>
        </div>

        <div className="section-block">
          <h3 className="section-title" style={{ marginBottom: 8 }}>
            系统钥匙串凭据（不在界面或本地配置回显明文）
          </h3>
          <div style={{ fontSize: 12.5, color: "var(--ink-secondary)", marginBottom: 10 }}>
            AgentHub 令牌来源：<span className="mono">{props.config.admin_token_source ?? "未配置"}</span>
            <br />
            ai-memory 令牌来源：<span className="mono">{props.config.ai_memory_token_source ?? "未配置"}</span>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={preferKeychain}
              onChange={(e) => setPreferKeychain(e.target.checked)}
            />
            优先写入 macOS 系统钥匙串（失败时自动回退至 0600 受限文件）
          </label>
          <div className="form-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="field">
              <label>更新 AgentHub 桌面管理密钥（可撤销 admin 密钥）</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  type="password"
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="ahadm_..."
                  value={adminToken}
                  onChange={(e) => setAdminToken(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !adminToken.trim()}
                  onClick={() => saveToken("admin")}
                >
                  保存密钥
                </button>
              </div>
            </div>
            <div className="field">
              <label>更新 ai-memory 只读密钥（留空则复用本机 0600 密钥）</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  type="password"
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="aim_..."
                  value={aiMemoryToken}
                  onChange={(e) => setAiMemoryToken(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !aiMemoryToken.trim()}
                  onClick={() => saveToken("ai_memory")}
                >
                  保存密钥
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="section-block" style={{ marginBottom: 0 }}>
          <h3 className="section-title" style={{ marginBottom: 8 }}>
            Notion / Markdown 只读简报预览（FR-016）
          </h3>
          <p style={{ margin: "0 0 8px", fontSize: 12.5, color: "var(--ink-secondary)" }}>
            未配置 Notion API 时，可按 V1.5 规范只读导入本机导出的 Markdown 文档进行核对（不自动改写规则或 Notion）。
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input mono"
              style={{ flex: 1 }}
              placeholder="~/CloudDrive/Projects/demo-app/guide.md"
              value={briefPath}
              onChange={(e) => setBriefPath(e.target.value)}
            />
            <button type="button" className="btn" onClick={loadBrief}>
              只读导入
            </button>
          </div>
          {briefPreview && (
            <div style={{ marginTop: 10 }}>
              <div className="notice-bar notice-untrusted" style={{ marginBottom: 8 }}>
                <span>已只读加载 {briefPreview.file_name}（不可信资料，仅供查阅）</span>
              </div>
              <pre className="code-box" style={{ maxHeight: 180 }}>
                {briefPreview.content.slice(0, 4000)}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
