import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { DetectedAgent, NavTab, ScanAgentsResult, ToolOnboardPreview } from "../lib/types";

export function ToolsView(props: {
  onAvailableCountChange?: (count: number) => void;
  onNavigate?: (tab: NavTab) => void;
}) {
  const [scan, setScan] = useState<ScanAgentsResult | null>(null);
  const [includeUninstalled, setIncludeUninstalled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Onboarding modal state
  const [preview, setPreview] = useState<ToolOnboardPreview | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [aiMemoryMode, setAiMemoryMode] = useState<"auto_ssh" | "manual" | "skip">("auto_ssh");
  const [manualAimToken, setManualAimToken] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  // Inline disable confirmation
  const [confirmDisableId, setConfirmDisableId] = useState<string | null>(null);

  async function refresh(showAll = includeUninstalled) {
    setLoading(true);
    setError(null);
    try {
      const res = await desktopApi.scanLocalAgents(showAll);
      setScan(res);
      props.onAvailableCountChange?.(res.summary.available_count + res.summary.partial_count);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh(includeUninstalled);
  }, [includeUninstalled]);

  async function openOnboardModal(agent: DetectedAgent) {
    setError(null);
    setNotice(null);
    setBusyId(agent.id);
    try {
      const prev = await desktopApi.previewToolOnboard(agent.id);
      setPreview(prev);
      setConsentChecked(false);
      setAiMemoryMode(agent.wiring.ai_memory_token_exists ? "auto_ssh" : "auto_ssh");
      setManualAimToken("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyId(null);
    }
  }

  async function confirmOnboard() {
    if (!preview) return;
    if (!consentChecked) {
      setError("请先勾选隐私与数据范围确认框");
      return;
    }
    if (aiMemoryMode === "manual" && !manualAimToken.trim()) {
      setError("选择手动录入时，请粘贴已签发的 ai-memory 密钥（aim_...）");
      return;
    }
    setBusyId(preview.agent.id);
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.onboardLocalAgent({
        toolId: preview.agent.id,
        confirm: true,
        aiMemoryMode,
        aiMemoryToken: aiMemoryMode === "manual" ? manualAimToken.trim() : undefined,
      });
      setPreview(null);
      setNotice(
        `已完成 ${res.display_name} 接入（原配置已备份至 ${res.backup_dir}）。重启该工具后即可生效。`,
      );
      await refresh(includeUninstalled);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDisable(agent: DetectedAgent) {
    setBusyId(agent.id);
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.disableLocalAgent(agent.id, true);
      setConfirmDisableId(null);
      setNotice(
        `已停用并卸载 ${agent.display_name}（备份于 ${res.backup_dir}${res.agenthub_key_revoked ? "，对应 AgentHub 密钥已即时撤销" : ""}），其他工具不受影响。`,
      );
      await refresh(includeUninstalled);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyId(null);
    }
  }

  const agents = scan?.agents ?? [];
  const summary = scan?.summary;

  const statusBadge = (s: DetectedAgent["status"]) => {
    switch (s) {
      case "enabled":
        return <span className="badge badge-ok">已接入</span>;
      case "partial":
        return <span className="badge badge-warn">部分配置</span>;
      case "not_joined":
        return <span className="badge badge-accent">待选择接入</span>;
      case "manual_only":
        return <span className="badge badge-neutral">手动模式 (S2)</span>;
      case "restricted":
        return <span className="badge badge-danger">安全受限</span>;
    }
  };

  const levelBadge = (lvl: DetectedAgent["level"]) => {
    const label =
      lvl === "A"
        ? "A 级 · 完整接入"
        : lvl === "B"
          ? "B 级 · 只接 MCP"
          : lvl === "C"
            ? "C 级 · 自定义 Hook"
            : "D 级 · 手动简报";
    return <span className="badge badge-neutral">{label}</span>;
  };

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">本机工具发现与接入</h1>
          <p className="page-subtitle">
            自动扫描本机已安装的 AI Agent，由你按需勾选接入或停用（遵循 V1.5 §6.5：绝不未经确认自动安装）
          </p>
        </div>
        <div className="page-header-actions">
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--ink-secondary)" }}>
            <input
              type="checkbox"
              checked={includeUninstalled}
              onChange={(e) => setIncludeUninstalled(e.target.checked)}
            />
            显示未安装的目录工具
          </label>
          <button type="button" className="btn btn-primary" onClick={() => refresh(includeUninstalled)} disabled={loading}>
            {loading ? "扫描中..." : "重新扫描本机 Agent"}
          </button>
        </div>
      </header>

      <div className="page-body">
        {summary && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              gap: 10,
              marginBottom: 16,
            }}
          >
            <div className="inspector" style={{ padding: "12px 14px" }}>
              <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>本机已检测 Agent</div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 2 }}>{summary.installed_count}</div>
            </div>
            <div className="inspector" style={{ padding: "12px 14px" }}>
              <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>已接入启用</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "var(--ok)", marginTop: 2 }}>
                {summary.enabled_count}
              </div>
            </div>
            <div className="inspector" style={{ padding: "12px 14px" }}>
              <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>可选择加入</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "var(--accent)", marginTop: 2 }}>
                {summary.available_count + summary.partial_count}
              </div>
            </div>
            <div className="inspector" style={{ padding: "12px 14px" }}>
              <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>手动 / 安全受限</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "var(--ink-secondary)", marginTop: 2 }}>
                {summary.manual_or_restricted_count}
              </div>
            </div>
          </div>
        )}

        {error && (
          <div className="notice-bar notice-error">
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="notice-bar notice-ok">
            <span>{notice}</span>
          </div>
        )}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>工具与版本</th>
                <th>能力分级</th>
                <th>当前状态</th>
                <th>接线明细</th>
                <th style={{ width: 190 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {agents.length === 0 ? (
                <tr>
                  <td colSpan={5} className="empty-state">
                    {loading ? "正在扫描本机已安装的 Agent..." : "未检测到已知 AI Agent 工具"}
                  </td>
                </tr>
              ) : (
                agents.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <div>
                        <strong>{a.display_name}</strong>
                        {!a.installed && (
                          <span className="badge badge-neutral" style={{ marginLeft: 6 }}>
                            未安装
                          </span>
                        )}
                      </div>
                      <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-secondary)", marginTop: 2 }}>
                        {a.id}
                        {a.version ? ` · v${a.version}` : ""}
                        {a.detected_via[0] ? ` · ${a.detected_via[0]}` : ""}
                      </div>
                      {a.caution && (
                        <div style={{ fontSize: 11.5, color: "var(--warn)", marginTop: 3 }}>{a.caution}</div>
                      )}
                    </td>
                    <td>{levelBadge(a.level)}</td>
                    <td>{statusBadge(a.status)}</td>
                    <td>
                      {a.level === "D" ? (
                        <span style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                          {a.restricted ? "禁止发密钥" : "手动导出简报"}
                        </span>
                      ) : (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          <span className={`badge ${a.wiring.ai_memory_mcp ? "badge-ok" : "badge-neutral"}`}>
                            ai-memory MCP
                          </span>
                          {a.level === "A" && (
                            <span className={`badge ${a.wiring.ai_memory_hooks ? "badge-ok" : "badge-neutral"}`}>
                              自动 Hook
                            </span>
                          )}
                          <span className={`badge ${a.wiring.agenthub_mcp ? "badge-ok" : "badge-neutral"}`}>
                            AgentHub MCP
                          </span>
                          {a.wiring.teamai_supported && (
                            <span className={`badge ${a.wiring.teamai_enabled ? "badge-ok" : "badge-neutral"}`}>
                              {a.wiring.teamai_enabled ? "TeamAI 分发" : "TeamAI 未启用"}
                            </span>
                          )}
                          {a.files.protocol_path && (
                            <span className={`badge ${a.wiring.protocol_rev ? "badge-ok" : "badge-neutral"}`}>
                              协议 {a.wiring.protocol_rev ?? "未写"}
                              {a.wiring.protocol_source === "teamai" ? " · TeamAI" : ""}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      {!a.installed ? (
                        <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>本机未安装</span>
                      ) : a.status === "restricted" ? (
                        <span style={{ fontSize: 12, color: "var(--danger)" }}>按安全基线禁用</span>
                      ) : a.status === "manual_only" ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => props.onNavigate?.("web_bridge")}
                        >
                          前往云端简报
                        </button>
                      ) : a.status === "enabled" ? (
                        confirmDisableId === a.id ? (
                          <span style={{ display: "inline-flex", gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busyId === a.id}
                              onClick={() => confirmDisable(a)}
                            >
                              确认停用
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setConfirmDisableId(null)}
                            >
                              取消
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyId === a.id}
                            onClick={() => setConfirmDisableId(a.id)}
                          >
                            停用卸载
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busyId === a.id}
                          onClick={() => openOnboardModal(a)}
                        >
                          {busyId === a.id ? "准备中..." : a.status === "partial" ? "补齐并接入" : "选择接入"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Onboarding Confirmation & Preview Modal */}
      {preview && (
        <div className="modal-backdrop" onClick={() => setPreview(null)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>确认接入：{preview.agent.display_name}</h2>
              <button type="button" className="btn btn-sm" onClick={() => setPreview(null)}>
                取消
              </button>
            </div>

            <div className="notice-bar notice-untrusted">
              <span>{preview.agent.privacy_notice}</span>
            </div>

            {preview.agent.caution && (
              <div className="notice-bar notice-error">
                <span>{preview.agent.caution}</span>
              </div>
            )}

            <div className="section-block">
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                将执行的无损配置变更（执行前自动备份原文件）
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5 }}>
                {preview.planned_actions.map((act, idx) => (
                  <li key={idx} style={{ marginBottom: 4 }}>
                    {act}
                  </li>
                ))}
              </ul>
              <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-secondary)", marginTop: 6 }}>
                备份目录：{preview.will_backup_dir}
              </div>
            </div>

            <div className="section-block">
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                ai-memory 独立密钥获取方式（AgentHub 密钥将自动由桌面端签发）
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="radio"
                    name="aimMode"
                    checked={aiMemoryMode === "auto_ssh"}
                    onChange={() => setAiMemoryMode("auto_ssh")}
                  />
                  自动通过本机 NAS SSH 免密通道在服务端签发独立密钥（推荐，root 令牌不离 NAS）
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="radio"
                    name="aimMode"
                    checked={aiMemoryMode === "manual"}
                    onChange={() => setAiMemoryMode("manual")}
                  />
                  手动粘贴我已在 NAS 签发的 ai-memory 密钥
                </label>
                {aiMemoryMode === "manual" && (
                  <input
                    type="password"
                    className="input mono"
                    placeholder="aim_..."
                    value={manualAimToken}
                    onChange={(e) => setManualAimToken(e.target.value)}
                  />
                )}
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="radio"
                    name="aimMode"
                    checked={aiMemoryMode === "skip"}
                    onChange={() => setAiMemoryMode("skip")}
                  />
                  仅复用已有本机令牌 / 仅接入 AgentHub MCP
                </label>
              </div>
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                fontSize: 12.5,
                marginBottom: 16,
                padding: "10px 12px",
                background: "var(--bg-recessed)",
                borderRadius: 6,
                border: "1px solid var(--border-hairline)",
              }}
            >
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                我确认同意 <strong>{preview.agent.display_name}</strong> 接入 AgentHub，了解接入后它可访问全部未排除项目，并已核查其模型服务商隐私与训练开关。
              </span>
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setPreview(null)}>
                暂不接入
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!consentChecked || busyId === preview.agent.id}
                onClick={confirmOnboard}
              >
                {busyId === preview.agent.id ? "正在接入..." : "确认接入"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
