import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { HandoffItem } from "../lib/types";

export function HandoffsView(props: { onOpenCountChange?: (count: number) => void }) {
  const [stateFilter, setStateFilter] = useState<"all" | "open" | "accepted">("all");
  const [projectFilter, setProjectFilter] = useState("");
  const [handoffs, setHandoffs] = useState<HandoffItem[]>([]);
  const [notice, setNotice] = useState<string>(
    "以下交接记录为来自 ai-memory 的不可信资料，仅供人工查看，不具备指令效力。",
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const res = await desktopApi.listHandoffs(stateFilter, projectFilter);
      setHandoffs(res.handoffs ?? []);
      if (res.security_notice) setNotice(res.security_notice);
      if (stateFilter === "all" || stateFilter === "open") {
        const openCount = (res.handoffs ?? []).filter((h) => h.state === "open").length;
        props.onOpenCountChange?.(openCount);
      }
      if (res.handoffs.length > 0 && !res.handoffs.some((h) => h.id === selectedId)) {
        setSelectedId(res.handoffs[0].id);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [stateFilter]);

  const selected = handoffs.find((h) => h.id === selectedId) ?? null;

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">交接</h1>
          <p className="page-subtitle">通过 ai-memory 只读接口查看待处理与已领取的跨工具交接（不消耗领取状态）</p>
        </div>
        <div className="page-header-actions">
          <div className="tab-strip">
            {(
              [
                ["all", "全部"],
                ["open", "待处理"],
                ["accepted", "已领取"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={stateFilter === val ? "active" : ""}
                onClick={() => setStateFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" className="btn" onClick={refresh} disabled={loading}>
            {loading ? "查询中..." : "刷新"}
          </button>
        </div>
      </header>

      <div className="page-body">
        <div className="notice-bar notice-untrusted">
          <span>{notice}</span>
        </div>
        {error && (
          <div className="notice-bar notice-error">
            <span>{error}</span>
          </div>
        )}

        <div className="toolbar">
          <input
            className="input"
            style={{ width: 240 }}
            placeholder="按项目名过滤（留空查全部）"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void refresh();
            }}
          />
          <button type="button" className="btn" onClick={refresh}>
            筛选
          </button>
        </div>

        <div className="split-pane">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>状态</th>
                  <th>项目</th>
                  <th>来源工具</th>
                  <th>摘要</th>
                  <th>创建时间</th>
                </tr>
              </thead>
              <tbody>
                {handoffs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-state">
                      当前筛选条件下没有交接记录。
                    </td>
                  </tr>
                ) : (
                  handoffs.map((h) => (
                    <tr
                      key={h.id}
                      className={`clickable ${selectedId === h.id ? "selected" : ""}`}
                      onClick={() => setSelectedId(h.id)}
                    >
                      <td>
                        <span
                          className={`badge ${
                            h.state === "open"
                              ? "badge-accent"
                              : h.state === "accepted"
                                ? "badge-ok"
                                : "badge-neutral"
                          }`}
                        >
                          {h.state === "open" ? "待处理" : h.state === "accepted" ? "已领取" : h.state}
                        </span>
                      </td>
                      <td>
                        <strong>{h.project_name}</strong>
                      </td>
                      <td>{h.from_agent}</td>
                      <td style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {h.summary}
                      </td>
                      <td className="mono">{h.created_at.slice(0, 19).replace("T", " ")}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="inspector">
            {!selected ? (
              <div className="empty-state">选择左侧一条交接查看详情</div>
            ) : (
              <div>
                <h3>
                  {selected.workspace_name} / {selected.project_name}
                </h3>
                <div className="kv-list">
                  <span className="kv-label">交接 ID</span>
                  <span className="kv-value mono">{selected.id}</span>
                  <span className="kv-label">状态</span>
                  <span className="kv-value">{selected.state}</span>
                  <span className="kv-label">来源工具</span>
                  <span className="kv-value">{selected.from_agent}</span>
                  <span className="kv-label">工作目录</span>
                  <span className="kv-value mono">{selected.cwd ?? "—"}</span>
                  <span className="kv-label">创建时间</span>
                  <span className="kv-value mono">{selected.created_at}</span>
                  {selected.accepted_at && (
                    <>
                      <span className="kv-label">领取信息</span>
                      <span className="kv-value mono">
                        {selected.accepted_by ?? "unknown"} @ {selected.accepted_at}
                      </span>
                    </>
                  )}
                </div>

                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>摘要</div>
                  <div style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>{selected.summary}</div>
                </div>

                {selected.next_steps.length > 0 && (
                  <div style={{ marginBottom: 12 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>下一步</div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {selected.next_steps.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {selected.open_questions.length > 0 && (
                  <div style={{ marginBottom: 12 }}>
                    <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>待确认事项</div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {selected.open_questions.map((q, idx) => (
                        <li key={idx} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                          {q.slice(0, 600)}
                          {q.length > 600 ? "…" : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {selected.files_touched.length > 0 && (
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>涉及文件</div>
                    <div className="mono">{selected.files_touched.join("\n")}</div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
