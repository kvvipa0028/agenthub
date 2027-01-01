import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";
import type { CombinedProjectsResponse } from "../lib/types";

export function ProjectsView() {
  const [data, setData] = useState<CombinedProjectsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Local directory .ai-memory.toml exclusion tool (no CLI needed for E2E-06)
  const [dirInput, setDirInput] = useState("");
  const [dirPreview, setDirPreview] = useState<{
    real_dir: string;
    marker_path: string;
    exists: boolean;
    is_pure_exclude: boolean;
    current_content: string | null;
  } | null>(null);

  // Merge helper for ai-memory projects (V1.5 §10)
  const [mergeSource, setMergeSource] = useState("");
  const [mergeTarget, setMergeTarget] = useState("");

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const res = await desktopApi.listProjectsCombined();
      setData(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function toggleArchiveExclude(slug: string, currentExcluded: boolean) {
    setError(null);
    setNotice(null);
    try {
      await desktopApi.setProjectExcluded(slug, !currentExcluded);
      setNotice(!currentExcluded ? `已将项目 ${slug} 设为排除（禁止归档）` : `已取消项目 ${slug} 的排除状态`);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  async function previewDir() {
    if (!dirInput.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const p = await desktopApi.previewLocalDirExclude(dirInput);
      setDirPreview(p);
    } catch (e) {
      setDirPreview(null);
      setError(String(e));
    }
  }

  async function applyDirExclude(exclude: boolean) {
    if (!dirPreview) return;
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.applyLocalDirExclude(dirPreview.real_dir, exclude);
      setNotice(
        exclude
          ? `已写入排除标记 ${res.marker_path}（server = "norecord"）`
          : `已移除排除标记 ${res.marker_path}，目录恢复记录`,
      );
      await previewDir();
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  }

  const archiveProjects = data?.archive_projects ?? [];
  const aimProjects = data?.ai_memory_projects ?? [];

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">项目</h1>
          <p className="page-subtitle">统一查看 ai-memory 记录项目与 AgentHub 归档项目，设置排除或规划合并</p>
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
            <h2 className="section-title">AgentHub 归档项目（{archiveProjects.length}）</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>项目标识</th>
                  <th>Git 远端身份</th>
                  <th>资料引用</th>
                  <th>状态</th>
                  <th style={{ width: 140 }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {archiveProjects.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-state">
                      暂无已登记归档项目。在「产物」页拖拽上传或通过 MCP 执行一次归档/代码核对后会自动出现。
                    </td>
                  </tr>
                ) : (
                  archiveProjects.map((proj) => {
                    const isExcluded = Boolean(proj.excluded);
                    return (
                      <tr key={proj.id}>
                        <td>
                          <strong>{proj.slug}</strong>
                        </td>
                        <td className="mono">{proj.git_remote ?? "—"}</td>
                        <td className="mono">{proj.docs_ref ?? "—"}</td>
                        <td>
                          <span className={`badge ${isExcluded ? "badge-danger" : "badge-ok"}`}>
                            {isExcluded ? "已排除" : "正常"}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className={`btn btn-sm ${isExcluded ? "" : "btn-danger"}`}
                            onClick={() => toggleArchiveExclude(proj.slug, isExcluded)}
                          >
                            {isExcluded ? "恢复归档" : "设为排除"}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="section-block">
          <div className="section-head">
            <h2 className="section-title">ai-memory 已记录项目（{aimProjects.length}）</h2>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>工作区</th>
                  <th>项目名</th>
                  <th>记忆页数</th>
                  <th>最近更新</th>
                </tr>
              </thead>
              <tbody>
                {aimProjects.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="empty-state">
                      未拉取到 ai-memory 项目（请确认 NAS 上 ai-memory 在线及本机密钥有效）。
                    </td>
                  </tr>
                ) : (
                  aimProjects.map((p) => (
                    <tr key={p.project_id}>
                      <td>{p.workspace_name}</td>
                      <td>
                        <strong>{p.project_name}</strong>
                        {/^(scratch|downloads|desktop|tmp)$/i.test(p.project_name) && (
                          <span className="badge badge-warn" style={{ marginLeft: 8 }}>
                            疑似临时目录
                          </span>
                        )}
                      </td>
                      <td>{p.page_count ?? 0}</td>
                      <td className="mono">{p.last_updated ? p.last_updated.slice(0, 19).replace("T", " ") : "—"}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="section-block">
          <div className="section-head">
            <h2 className="section-title">本机目录排除标记（.ai-memory.toml）</h2>
          </div>
          <div className="form-grid" style={{ gridTemplateColumns: "1fr auto" }}>
            <div className="field">
              <label>输入要排除或恢复记录的本机目录（先预览，不静默覆盖自定义标记）</label>
              <input
                className="input mono"
                placeholder="~/Downloads 或 ~/Desktop/private-temp"
                value={dirInput}
                onChange={(e) => setDirInput(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <button type="button" className="btn" onClick={previewDir}>
                检查目录
              </button>
            </div>
          </div>

          {dirPreview && (
            <div className="inspector" style={{ marginBottom: 14 }}>
              <div className="kv-list" style={{ marginTop: 0 }}>
                <span className="kv-label">实际目录</span>
                <span className="kv-value mono">{dirPreview.real_dir}</span>
                <span className="kv-label">标记路径</span>
                <span className="kv-value mono">{dirPreview.marker_path}</span>
                <span className="kv-label">当前状态</span>
                <span className="kv-value">
                  {dirPreview.is_pure_exclude
                    ? "已设置排除（server = \"norecord\"）"
                    : dirPreview.exists
                      ? "存在自定义 .ai-memory.toml（受保护，禁止自动覆盖）"
                      : "未排除（默认记录）"}
                </span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {!dirPreview.is_pure_exclude && !dirPreview.exists && (
                  <button type="button" className="btn btn-danger" onClick={() => applyDirExclude(true)}>
                    写入排除标记
                  </button>
                )}
                {dirPreview.is_pure_exclude && (
                  <button type="button" className="btn btn-primary" onClick={() => applyDirExclude(false)}>
                    移除排除标记（恢复记录）
                  </button>
                )}
              </div>
            </div>
          )}

          {data && data.local_exclusions.length > 0 && (
            <div style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
              已检测到的本机排除目录：
              {data.local_exclusions.map((e) => (
                <span key={e.path} className="mono" style={{ marginLeft: 8 }}>
                  {e.path}
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="section-block" style={{ marginBottom: 0 }}>
          <div className="section-head">
            <h2 className="section-title">合并拆分项目（ai-memory merge-project）</h2>
          </div>
          <p style={{ margin: "0 0 10px", fontSize: 12.5, color: "var(--ink-secondary)" }}>
            遵循 V1.5 安全边界，ai-memory 的 root 令牌仅存放在 NAS，本端生成预览与合并命令供你在 NAS 核验执行。
          </p>
          <div className="form-grid">
            <div className="field">
              <label>待合并源项目</label>
              <select className="select" value={mergeSource} onChange={(e) => setMergeSource(e.target.value)}>
                <option value="">选择源项目...</option>
                {aimProjects.map((p) => (
                  <option key={p.project_id} value={p.project_name}>
                    {p.workspace_name}/{p.project_name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>合并目标项目</label>
              <select className="select" value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)}>
                <option value="">选择目标项目...</option>
                {aimProjects.map((p) => (
                  <option key={p.project_id} value={p.project_name}>
                    {p.workspace_name}/{p.project_name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {mergeSource && mergeTarget && mergeSource !== mergeTarget && (
            <pre className="code-box">
{`# 1) 在 NAS 上先演练（不修改数据）
docker exec ai-memory ai-memory merge-project --workspace default --from ${mergeSource} --into ${mergeTarget}

# 2) 核对无误后加 --confirm 执行无损合并
docker exec ai-memory ai-memory merge-project --workspace default --from ${mergeSource} --into ${mergeTarget} --confirm`}
            </pre>
          )}
        </section>
      </div>
    </div>
  );
}
