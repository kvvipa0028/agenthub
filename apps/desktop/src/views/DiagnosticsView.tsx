import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { CodeStateItem, DoctorReport } from "../lib/types";

export function DiagnosticsView() {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [codeStates, setCodeStates] = useState<CodeStateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [backingUp, setBackingUp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const [doc, cs] = await Promise.all([
        desktopApi.runDoctor(),
        desktopApi.listCodeStates().catch(() => ({ code_states: [] })),
      ]);
      setReport(doc);
      setCodeStates(cs.code_states ?? []);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function runBackup() {
    setBackingUp(true);
    setError(null);
    setBackupMsg(null);
    try {
      const res = await desktopApi.triggerBackup(14);
      setBackupMsg(
        `热备完成：产物版本=${res.artifact_version_count}，库 SHA-256=${res.db_sha256.slice(0, 16)}…，时间=${res.created_at}`,
      );
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBackingUp(false);
    }
  }

  const tri = (v: string) => (v === "yes" ? "有" : v === "no" ? "无" : "未知");

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">诊断</h1>
          <p className="page-subtitle">核查规则版本、Hook/MCP 接线、网盘卫生、新增项目、代码状态与 NAS 备份健康</p>
        </div>
        <div className="page-header-actions">
          <button type="button" className="btn btn-primary" disabled={backingUp} onClick={runBackup}>
            {backingUp ? "热备执行中..." : "立即触发 NAS 热备"}
          </button>
          <button type="button" className="btn" onClick={refresh} disabled={loading}>
            {loading ? "诊断中..." : "重新诊断"}
          </button>
        </div>
      </header>

      <div className="page-body">
        {error && (
          <div className="notice-bar notice-error">
            <span>{error}</span>
          </div>
        )}
        {backupMsg && (
          <div className="notice-bar notice-ok">
            <span>{backupMsg}</span>
          </div>
        )}

        <section className="section-block">
          <div className="section-head">
            <h2 className="section-title">
              本机与服务端诊断结果
              {report && (
                <span
                  className={`badge ${
                    report.overall === "ok"
                      ? "badge-ok"
                      : report.overall === "warn"
                        ? "badge-warn"
                        : "badge-danger"
                  }`}
                  style={{ marginLeft: 10 }}
                >
                  {report.overall.toUpperCase()}
                </span>
              )}
            </h2>
            {report && (
              <span className="mono" style={{ color: "var(--ink-muted)" }}>
                {report.checked_at}
              </span>
            )}
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 90 }}>状态</th>
                  <th style={{ width: 220 }}>检查项</th>
                  <th>诊断结论</th>
                </tr>
              </thead>
              <tbody>
                {!report ? (
                  <tr>
                    <td colSpan={3} className="empty-state">
                      {loading ? "正在运行 agenthub doctor..." : "暂无诊断结果"}
                    </td>
                  </tr>
                ) : (
                  report.checks.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <span
                          className={`badge ${
                            c.status === "ok"
                              ? "badge-ok"
                              : c.status === "warn"
                                ? "badge-warn"
                                : "badge-danger"
                          }`}
                        >
                          {c.status.toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <strong>{c.title}</strong>
                      </td>
                      <td>{c.summary}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="section-block" style={{ marginBottom: 0 }}>
          <div className="section-head">
            <h2 className="section-title">最近代码状态观测（check_code_state）</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>项目</th>
                  <th>分支</th>
                  <th>可取回版本</th>
                  <th>未提交</th>
                  <th>未推送</th>
                  <th>来源设备</th>
                  <th>观测时间</th>
                </tr>
              </thead>
              <tbody>
                {codeStates.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-state">
                      暂无代码状态记录。运行 agenthub code-state 或在 Agent 中调用 check_code_state 后显示。
                    </td>
                  </tr>
                ) : (
                  codeStates.map((cs) => (
                    <tr key={cs.id}>
                      <td>
                        <strong>{cs.project}</strong>
                      </td>
                      <td className="mono">{cs.branch ?? "—"}</td>
                      <td className="mono">
                        {cs.recoverable_status === "confirmed" && cs.recoverable_sha
                          ? cs.recoverable_sha.slice(0, 12)
                          : "未确认"}
                      </td>
                      <td>
                        <span className={`badge ${cs.uncommitted === "no" ? "badge-ok" : "badge-warn"}`}>
                          {tri(cs.uncommitted)}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${cs.unpushed === "no" ? "badge-ok" : "badge-warn"}`}>
                          {tri(cs.unpushed)}
                        </span>
                      </td>
                      <td>
                        {cs.source_agent}@{cs.device_name}
                      </td>
                      <td className="mono">{cs.observed_at.slice(0, 19).replace("T", " ")}</td>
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
