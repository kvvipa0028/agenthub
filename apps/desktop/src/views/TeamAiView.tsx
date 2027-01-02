import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { TeamAiDoctorResult, TeamAiPullResult, TeamAiStatusReport } from "../lib/types";

export function TeamAiView(props: { onStatusChanged?: () => void }) {
  const [status, setStatus] = useState<TeamAiStatusReport | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pullOutput, setPullOutput] = useState<TeamAiPullResult | null>(null);
  const [doctorOutput, setDoctorOutput] = useState<TeamAiDoctorResult | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const res = await desktopApi.getTeamAiStatus();
      setStatus(res);
      setSelectedAgents(res.enabled_agents);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleHarden() {
    setBusyAction("harden");
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.hardenTeamAi(true);
      setStatus(res.status);
      setSelectedAgents(res.status.enabled_agents);
      setNotice(
        `已完成 TeamAI 安全基线加固（修改 ${res.modified_files.length} 个配置文件，原文件已备份至 ${res.backup_dir}）。`,
      );
      props.onStatusChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncProtocol(runPull: boolean, dryRun: boolean) {
    setBusyAction(runPull ? "sync-pull" : dryRun ? "sync-dry" : "sync");
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.syncProtocolToTeamAi({ runPull, dryRun });
      setStatus(res.status);
      if (res.pull_result) setPullOutput(res.pull_result);
      setNotice(
        `已将全局工作协议 (${res.protocol_rev}) 写入 ${res.target_path}${
          runPull ? " 并完成分发同步" : dryRun ? " 并生成 --dry-run 差异预览" : ""
        }。`,
      );
      props.onStatusChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePull(dryRun: boolean, force = false) {
    setBusyAction(dryRun ? "pull-dry" : "pull");
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.pullTeamAi({ dryRun, force });
      setPullOutput(res);
      if (res.ok) {
        setNotice(
          dryRun
            ? "TeamAI 分发差异预览完成（未写入本机配置，ai-memory 接线完整）。"
            : "TeamAI 规则与 Skills 同步完成，且已核验 ai-memory Hook/MCP 未被覆盖。",
        );
      } else {
        setError(res.warnings[0] ?? res.stderr ?? `teamai pull 返回退出码 ${res.exit_code}`);
      }
      await refresh();
      props.onStatusChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveAgents() {
    setBusyAction("agents");
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.updateTeamAiAgents({ set: selectedAgents });
      setStatus(res.status);
      setSelectedAgents(res.enabled_agents);
      setNotice(
        `已更新 TeamAI 分发目标工具（共 ${res.enabled_agents.length} 个，备份于 ${res.backup_dir}）。点击「执行 TeamAI 分发」使新工具生效。`,
      );
      props.onStatusChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTeamAiDoctor() {
    setBusyAction("doctor");
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.runTeamAiDoctor();
      setDoctorOutput(res);
      setNotice(res.summary);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyAction(null);
    }
  }

  function toggleAgent(id: string) {
    setSelectedAgents((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  const agentsDirty =
    status !== null &&
    ([...selectedAgents].sort().join(",") !== [...status.enabled_agents].sort().join(","));

  const totalResources = status
    ? status.resources.rules.length +
      status.resources.skills.length +
      status.resources.agents.length +
      status.resources.docs.length +
      status.resources.mcp.length +
      status.resources.hooks.length +
      status.resources.workflows.length
    : 0;

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">TeamAI 规则与 Skills 分发</h1>
          <p className="page-subtitle">
            三层协作架构中的分发层：统一纳管 TeamAI CLI 安全基线（V1.5 §5.2）、全局协议同步、目标工具与仓库资源
          </p>
        </div>
        <div className="page-header-actions">
          <button
            type="button"
            className="btn"
            onClick={handleTeamAiDoctor}
            disabled={busyAction !== null || !status?.installed}
          >
            {busyAction === "doctor" ? "诊断中..." : "运行 teamai doctor"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={refresh}
            disabled={loading || busyAction !== null}
          >
            {loading ? "刷新中..." : "刷新状态"}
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

        {status && (
          <>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                gap: 10,
                marginBottom: 16,
              }}
            >
              <div className="inspector" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>TeamAI CLI 版本</div>
                <div style={{ fontSize: 19, fontWeight: 700, marginTop: 2 }}>
                  {status.installed ? `v${status.version ?? "unknown"}` : "未安装"}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                  {status.initialized ? `Scope: ${status.scope ?? "user"}` : "尚未初始化"}
                </div>
              </div>

              <div className="inspector" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>V1.5 §5.2 安全基线</div>
                <div
                  style={{
                    fontSize: 19,
                    fontWeight: 700,
                    marginTop: 2,
                    color: status.guardrails.compliant ? "var(--ok)" : "var(--warn)",
                  }}
                >
                  {status.guardrails.passed_count} / {status.guardrails.total_count}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                  {status.guardrails.compliant ? "全部合规" : "存在待加固项"}
                </div>
              </div>

              <div className="inspector" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>已启用分发工具</div>
                <div style={{ fontSize: 19, fontWeight: 700, color: "var(--accent)", marginTop: 2 }}>
                  {status.enabled_agents.length}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                  协议：{status.protocol_in_repo.matches_expected ? status.protocol_in_repo.rev : "待同步"}
                </div>
              </div>

              <div className="inspector" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>团队仓库资源数</div>
                <div style={{ fontSize: 19, fontWeight: 700, marginTop: 2 }}>{totalResources}</div>
                <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 2 }}>
                  Rules {status.resources.rules.length} · Skills {status.resources.skills.length} · Agents{" "}
                  {status.resources.agents.length}
                </div>
              </div>
            </div>

            {/* Team Repo & Actions */}
            <section className="section-block">
              <div className="section-head">
                <h2 className="section-title">受管团队仓库与同步操作</h2>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null || !status.initialized}
                    onClick={() => handleSyncProtocol(false, false)}
                  >
                    {busyAction === "sync" ? "写入中..." : "同步全局协议到仓库"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null || !status.installed || !status.initialized}
                    onClick={() => handlePull(true, false)}
                  >
                    {busyAction === "pull-dry" ? "预览中..." : "预览分发差异 (--dry-run)"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction !== null || !status.installed || !status.initialized}
                    onClick={() => handlePull(false, true)}
                  >
                    {busyAction === "pull" ? "同步中..." : "执行 TeamAI 分发 (pull)"}
                  </button>
                </div>
              </div>

              <div className="inspector">
                <div className="kv-list" style={{ margin: 0 }}>
                  <div className="kv-label">远端仓库</div>
                  <div className="kv-value mono">{status.repo.remote ?? "未配置"}</div>
                  <div className="kv-label">本机路径</div>
                  <div className="kv-value mono">{status.repo.local_path ?? "—"}</div>
                  <div className="kv-label">分支 / Commit</div>
                  <div className="kv-value mono">
                    {status.repo.branch ?? "—"} @ {status.repo.head_sha ?? "—"}
                    {status.repo.dirty_files.length > 0 && (
                      <span className="badge badge-warn" style={{ marginLeft: 8 }}>
                        未提交变更 {status.repo.dirty_files.length} 项
                      </span>
                    )}
                  </div>
                  <div className="kv-label">最近同步</div>
                  <div className="kv-value mono">
                    {status.sync.last_pull ?? "暂无记录"}
                    {status.sync.last_pull_rev ? ` (${status.sync.last_pull_rev})` : ""}
                  </div>
                  <div className="kv-label">全局工作协议</div>
                  <div className="kv-value">
                    {status.protocol_in_repo.present ? (
                      <span
                        className={`badge ${
                          status.protocol_in_repo.matches_expected ? "badge-ok" : "badge-warn"
                        }`}
                      >
                        已入库 · {status.protocol_in_repo.rev ?? "未知版本"}
                      </span>
                    ) : (
                      <span className="badge badge-warn">
                        未入库（点击「同步全局协议到仓库」写入 rules/agenthub-protocol.md）
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </section>

            {/* V1.5 §5.2 Guardrails */}
            <section className="section-block">
              <div className="section-head">
                <h2 className="section-title">V1.5 §5.2 安全基线守卫（职责边界：会话归 ai-memory，规则归 TeamAI）</h2>
                <button
                  type="button"
                  className={`btn btn-sm ${status.guardrails.compliant ? "" : "btn-primary"}`}
                  disabled={busyAction !== null || !status.initialized}
                  onClick={handleHarden}
                >
                  {busyAction === "harden"
                    ? "加固中..."
                    : status.guardrails.compliant
                      ? "重新校验并加固"
                      : "一键加固安全基线"}
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th style={{ width: 84 }}>状态</th>
                      <th style={{ width: 280 }}>基线项</th>
                      <th style={{ width: 170 }}>期望值</th>
                      <th>当前生效值</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.guardrails.checks.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <span
                            className={`badge ${
                              c.ok ? "badge-ok" : c.severity === "fail" ? "badge-danger" : "badge-warn"
                            }`}
                          >
                            {c.ok ? "合规" : c.severity === "fail" ? "高风险" : "待加固"}
                          </span>
                        </td>
                        <td>
                          <strong>{c.title}</strong>
                        </td>
                        <td className="mono">{c.expected}</td>
                        <td className="mono">{c.actual}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Target agents management */}
            <section className="section-block">
              <div className="section-head">
                <h2 className="section-title">TeamAI 分发目标工具（~/.teamai/config.yaml · enabledAgents）</h2>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!agentsDirty || busyAction !== null || !status.initialized}
                  onClick={handleSaveAgents}
                >
                  {busyAction === "agents" ? "保存中..." : "保存目标工具清单"}
                </button>
              </div>
              <div
                className="inspector"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
                  gap: 8,
                }}
              >
                {status.known_agents.map((a) => {
                  const checked = selectedAgents.includes(a.teamai_id);
                  return (
                    <label
                      key={a.teamai_id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: 6,
                        border: `1px solid ${checked ? "var(--accent)" : "var(--border-hairline)"}`,
                        background: checked ? "var(--accent-soft)" : "var(--bg-surface)",
                        cursor: "pointer",
                        fontSize: 12.5,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleAgent(a.teamai_id)}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600 }}>{a.label}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
                          teamai: {a.teamai_id}
                          {a.agenthub_id ? ` · ah: ${a.agenthub_id}` : ""}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </section>

            {/* Resources Inventory */}
            <section className="section-block">
              <div className="section-head">
                <h2 className="section-title">团队仓库资源清单</h2>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th style={{ width: 130 }}>类别</th>
                      <th style={{ width: 80 }}>数量</th>
                      <th>条目</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ["rules", "规则 (rules/)"],
                        ["skills", "技能 (skills/)"],
                        ["agents", "子代理 (agents/)"],
                        ["docs", "文档 (docs/)"],
                        ["mcp", "MCP (mcp/)"],
                        ["hooks", "Hooks (hooks/)"],
                        ["workflows", "工作流 (workflows/)"],
                      ] as const
                    ).map(([key, label]) => {
                      const items = status.resources[key];
                      return (
                        <tr key={key}>
                          <td>
                            <strong>{label}</strong>
                          </td>
                          <td className="mono">{items.length}</td>
                          <td className="mono" style={{ color: items.length ? "var(--ink-primary)" : "var(--ink-muted)" }}>
                            {items.length > 0 ? items.join(", ") : "(空)"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {pullOutput && (
              <section className="section-block">
                <div className="section-head">
                  <h2 className="section-title">
                    最近一次 TeamAI {pullOutput.dry_run ? "预览 (--dry-run)" : "同步 (pull)"} 输出
                    <span
                      className={`badge ${pullOutput.ai_memory_intact ? "badge-ok" : "badge-danger"}`}
                      style={{ marginLeft: 10 }}
                    >
                      ai-memory 接线：{pullOutput.ai_memory_intact ? "完整未受影响" : "检测到异常"}
                    </span>
                  </h2>
                </div>
                <pre className="code-box" style={{ maxHeight: 240 }}>
                  {pullOutput.stdout || pullOutput.stderr || "(无输出)"}
                </pre>
              </section>
            )}

            {doctorOutput && (
              <section className="section-block" style={{ marginBottom: 0 }}>
                <div className="section-head">
                  <h2 className="section-title">
                    teamai doctor 诊断报告
                    <span
                      className={`badge ${doctorOutput.ok ? "badge-ok" : "badge-warn"}`}
                      style={{ marginLeft: 10 }}
                    >
                      {doctorOutput.summary}
                    </span>
                  </h2>
                </div>
                <pre className="code-box" style={{ maxHeight: 240 }}>
                  {doctorOutput.stdout.slice(0, 6000)}
                </pre>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
