import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { ApiKeyItem, AuditEventItem } from "../lib/types";

export function KeysView() {
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [events, setEvents] = useState<AuditEventItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create key form
  const [label, setLabel] = useState("");
  const [toolName, setToolName] = useState("omp");
  const [deviceName, setDeviceName] = useState("macbook");
  const [role, setRole] = useState<"agent" | "admin">("agent");
  const [creating, setCreating] = useState(false);
  const [issuedOnce, setIssuedOnce] = useState<{ label: string; token: string } | null>(null);

  // Inline revoke confirmation
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const [kRes, aRes] = await Promise.all([
        desktopApi.listKeys(),
        desktopApi.listAuditEvents(40),
      ]);
      setKeys(kRes.keys ?? []);
      setEvents(aRes.events ?? []);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleCreate() {
    if (!label.trim() || !toolName.trim() || !deviceName.trim()) {
      setError("请完整填写密钥名称、工具名和设备名");
      return;
    }
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.createKey({
        label: label.trim(),
        toolName: toolName.trim(),
        deviceName: deviceName.trim(),
        role,
      });
      setIssuedOnce({ label: res.key.label, token: res.token });
      setLabel("");
      setNotice(`已签发密钥 ${res.key.label}（明文仅此次显示）`);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  }

  async function saveIssued0600() {
    if (!issuedOnce) return;
    setError(null);
    try {
      const res = await desktopApi.saveIssuedKeyToFile(issuedOnce.label, issuedOnce.token);
      setNotice(`已以 ${res.mode} 权限写入 ${res.path}`);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleRevoke(id: string, keyLabel: string) {
    setError(null);
    setNotice(null);
    try {
      await desktopApi.revokeKey(id);
      setConfirmRevokeId(null);
      setNotice(`已撤销密钥 ${keyLabel}，该密钥将立即返回 401，其他工具不受影响`);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">设备与密钥</h1>
          <p className="page-subtitle">单所有者、按工具与设备独立签发与即时撤销密钥，并查看服务端审计日志</p>
        </div>
        <div className="page-header-actions">
          <button type="button" className="btn" onClick={refresh} disabled={loading}>
            {loading ? "刷新中..." : "刷新"}
          </button>
        </div>
      </header>

      <div className="page-body">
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

        <section className="section-block">
          <div className="section-head">
            <h2 className="section-title">签发新密钥</h2>
          </div>
          <div className="form-grid">
            <div className="field">
              <label>密钥标识（按“工具-电脑”命名）</label>
              <input
                className="input mono"
                placeholder="例如 omp-macbook"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div className="field">
              <label>工具名</label>
              <input className="input" value={toolName} onChange={(e) => setToolName(e.target.value)} />
            </div>
            <div className="field">
              <label>设备名</label>
              <input className="input" value={deviceName} onChange={(e) => setDeviceName(e.target.value)} />
            </div>
            <div className="field">
              <label>角色</label>
              <select
                className="select"
                value={role}
                onChange={(e) => setRole(e.target.value as "agent" | "admin")}
              >
                <option value="agent">agent（工具日常使用）</option>
                <option value="admin">admin（桌面管理端专用）</option>
              </select>
            </div>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <button type="button" className="btn btn-primary" disabled={creating} onClick={handleCreate}>
                {creating ? "签发中..." : "签发密钥"}
              </button>
            </div>
          </div>

          {issuedOnce && (
            <div className="inspector" style={{ marginBottom: 14 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                新密钥已生成：{issuedOnce.label}（关闭后无法再次查看明文）
              </div>
              <div className="code-box" style={{ marginBottom: 10 }}>
                {issuedOnce.token}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => navigator.clipboard?.writeText(issuedOnce.token)}
                >
                  复制令牌
                </button>
                <button type="button" className="btn btn-sm btn-primary" onClick={saveIssued0600}>
                  以 0600 写入本机令牌目录
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setIssuedOnce(null)}>
                  我已保存，隐藏明文
                </button>
              </div>
            </div>
          )}
        </section>

        <section className="section-block">
          <div className="section-head">
            <h2 className="section-title">已签发密钥（{keys.length}）</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>标识</th>
                  <th>工具 / 设备</th>
                  <th>角色</th>
                  <th>前缀</th>
                  <th>状态</th>
                  <th>最近使用</th>
                  <th style={{ width: 170 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {keys.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-state">
                      无法读取密钥列表（请确认左下角「凭据与设置」中已配置具备 admin 权限的桌面管理密钥）。
                    </td>
                  </tr>
                ) : (
                  keys.map((k) => {
                    const revoked = Boolean(k.revoked_at);
                    return (
                      <tr key={k.id}>
                        <td>
                          <strong>{k.label}</strong>
                        </td>
                        <td>
                          {k.tool_name} / {k.device_name}
                        </td>
                        <td>
                          <span className={`badge ${k.role === "admin" ? "badge-accent" : "badge-neutral"}`}>
                            {k.role}
                          </span>
                        </td>
                        <td className="mono">{k.key_prefix}…</td>
                        <td>
                          <span className={`badge ${revoked ? "badge-danger" : "badge-ok"}`}>
                            {revoked ? "已撤销" : "有效"}
                          </span>
                        </td>
                        <td className="mono">
                          {k.last_used_at ? k.last_used_at.slice(0, 19).replace("T", " ") : "尚未使用"}
                        </td>
                        <td>
                          {revoked ? (
                            <span style={{ color: "var(--ink-muted)", fontSize: 12 }}>—</span>
                          ) : confirmRevokeId === k.id ? (
                            <span style={{ display: "inline-flex", gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={() => handleRevoke(k.id, k.label)}
                              >
                                确认撤销
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => setConfirmRevokeId(k.id)}
                            >
                              撤销密钥
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="section-block" style={{ marginBottom: 0 }}>
          <div className="section-head">
            <h2 className="section-title">最近审计事件（{events.length}）</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作者</th>
                  <th>动作</th>
                  <th>资源</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {events.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-state">
                      暂无审计记录
                    </td>
                  </tr>
                ) : (
                  events.map((ev) => (
                    <tr key={ev.id}>
                      <td className="mono">{ev.created_at.slice(0, 19).replace("T", " ")}</td>
                      <td>{ev.actor_label}</td>
                      <td className="mono">{ev.action}</td>
                      <td className="mono">
                        {ev.resource_type}
                        {ev.resource_id ? `:${ev.resource_id.slice(0, 8)}` : ""}
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            ev.outcome === "ok"
                              ? "badge-ok"
                              : ev.outcome === "denied"
                                ? "badge-danger"
                                : "badge-warn"
                          }`}
                        >
                          {ev.outcome}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
