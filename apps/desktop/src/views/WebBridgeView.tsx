import { useEffect, useState } from "react";
import { desktopApi } from "../lib/tauri";

const TARGETS = [
  ["chatgpt-web", "ChatGPT 网页版"],
  ["gemini-web", "Gemini 网页版"],
  ["grok-web", "Grok 网页版"],
] as const;

export function WebBridgeView() {
  const [project, setProject] = useState("");
  const [target, setTarget] = useState<"chatgpt-web" | "gemini-web" | "grok-web">("chatgpt-web");
  const [scope, setScope] = useState<"personal" | "company">("personal");
  const [notes, setNotes] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<{
    export_path: string;
    redacted_count: number;
    markdown: string;
    capabilities: { display_name: string; supported: string[]; unsupported: string[]; privacy_notice: string };
  } | null>(null);

  // Inbox state
  const [inboxDir, setInboxDir] = useState("");
  const [inboxFiles, setInboxFiles] = useState<{ name: string; path: string; size_bytes: number }[]>([]);
  const [selectedFile, setSelectedFile] = useState("");
  const [inboxProject, setInboxProject] = useState("");
  const [inboxSource, setInboxSource] = useState<"chatgpt-web" | "gemini-web" | "grok-web">("chatgpt-web");
  const [inboxDesc, setInboxDesc] = useState("");
  const [archiving, setArchiving] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refreshInbox() {
    try {
      const res = await desktopApi.listInboxFiles();
      setInboxDir(res.inbox_dir);
      setInboxFiles(res.files ?? []);
      if (res.files.length > 0 && !selectedFile) {
        setSelectedFile(res.files[0].path);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    void refreshInbox();
  }, []);

  async function handleExport() {
    if (!project.trim()) {
      setError("请填写要导出简报的项目名");
      return;
    }
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.exportWebBrief({
        project: project.trim(),
        target,
        scope,
        notes: notes.trim() || undefined,
      });
      setExported({
        export_path: res.export_path,
        redacted_count: res.redacted_count,
        markdown: res.markdown,
        capabilities: res.capabilities,
      });
      setNotice(
        `简报已导出至 ${res.export_path}（自动脱敏拦截 ${res.redacted_count} 处，权限 0600），人工复核后可粘贴给网页版使用。`,
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setExporting(false);
    }
  }

  async function handleArchiveInbox() {
    if (!selectedFile || !inboxProject.trim() || !inboxDesc.trim()) {
      setError("请选择 inbox 文件并填写目标项目名与产物说明");
      return;
    }
    setArchiving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.archiveInboxFile({
        filePath: selectedFile,
        project: inboxProject.trim(),
        source: inboxSource,
        description: inboxDesc.trim(),
        category: "report",
        moveToProcessed: true,
      });
      setNotice(
        `已归档至项目 ${res.project}（v${res.version}，SHA-256: ${res.sha256.slice(0, 14)}…），原文件已移至 inbox/processed/`,
      );
      setSelectedFile("");
      setInboxDesc("");
      await refreshInbox();
    } catch (e) {
      setError(String(e));
    } finally {
      setArchiving(false);
    }
  }

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">云端简报（S2 网页版桥接）</h1>
          <p className="page-subtitle">
            为 ChatGPT / Gemini / Grok 网页版导出脱敏项目简报（无密钥、无公网入口），并将网页版产出从 inbox/ 归档回流
          </p>
        </div>
        <div className="page-header-actions">
          <button type="button" className="btn" onClick={refreshInbox}>
            刷新 inbox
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
            <h2 className="section-title">1. 导出网页版脱敏 Markdown 简报</h2>
          </div>

          {target === "gemini-web" && scope === "company" && (
            <div className="notice-bar notice-error">
              <span>V1.5 §12.2 红线：公司项目简报禁止导入 Gemini 网页版，导出会被自动拒绝。</span>
            </div>
          )}

          <div className="form-grid">
            <div className="field">
              <label>项目名（如 my-project / firmware-demo）</label>
              <input
                className="input mono"
                placeholder="输入项目 slug"
                value={project}
                onChange={(e) => setProject(e.target.value)}
              />
            </div>
            <div className="field">
              <label>目标网页端</label>
              <select
                className="select"
                value={target}
                onChange={(e) => setTarget(e.target.value as "chatgpt-web" | "gemini-web" | "grok-web")}
              >
                {TARGETS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>资料范围</label>
              <select
                className="select"
                value={scope}
                onChange={(e) => setScope(e.target.value as "personal" | "company")}
              >
                <option value="personal">个人项目</option>
                <option value="company">公司项目（仅允许非 Gemini 网页版）</option>
              </select>
            </div>
            <div className="field">
              <label>补充上下文（可选）</label>
              <input
                className="input"
                placeholder="本次希望网页版协助分析的问题"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <button type="button" className="btn btn-primary" disabled={exporting} onClick={handleExport}>
                {exporting ? "导出脱敏中..." : "导出脱敏简报"}
              </button>
            </div>
          </div>

          {exported && (
            <div className="inspector">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <strong>
                  已生成 {exported.capabilities.display_name} 简报（自动拦截脱敏 {exported.redacted_count} 处）
                </strong>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => navigator.clipboard?.writeText(exported.markdown)}
                  >
                    复制 Markdown
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => desktopApi.revealInFinder(exported.export_path)}
                  >
                    在访达中显示
                  </button>
                </div>
              </div>
              <pre className="code-box" style={{ maxHeight: 260 }}>
                {exported.markdown}
              </pre>
            </div>
          )}
        </section>

        <section className="section-block" style={{ marginBottom: 0 }}>
          <div className="section-head">
            <h2 className="section-title">2. 网页版结果回流归档（inbox/）</h2>
            {inboxDir && (
              <button type="button" className="btn btn-sm" onClick={() => desktopApi.revealInFinder(inboxDir)}>
                在访达中打开 inbox/
              </button>
            )}
          </div>
          <p style={{ margin: "0 0 10px", fontSize: 12.5, color: "var(--ink-secondary)" }}>
            将 ChatGPT / Gemini / Grok 网页版生成的报告或代码文件存入 <span className="mono">{inboxDir || "~/.local/share/agenthub/inbox"}</span>，选中后归档到对应项目。
          </p>

          <div className="form-grid">
            <div className="field">
              <label>待归档 inbox 文件（{inboxFiles.length} 个）</label>
              <select
                className="select mono"
                value={selectedFile}
                onChange={(e) => setSelectedFile(e.target.value)}
              >
                <option value="">选择文件...</option>
                {inboxFiles.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.name} ({(f.size_bytes / 1024).toFixed(1)} KB)
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>归档目标项目</label>
              <input
                className="input mono"
                placeholder="例如 my-project"
                value={inboxProject}
                onChange={(e) => setInboxProject(e.target.value)}
              />
            </div>
            <div className="field">
              <label>来源网页版</label>
              <select
                className="select"
                value={inboxSource}
                onChange={(e) => setInboxSource(e.target.value as "chatgpt-web" | "gemini-web" | "grok-web")}
              >
                {TARGETS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>产物说明</label>
              <input
                className="input"
                placeholder="如：ChatGPT 网页版方案评审稿"
                value={inboxDesc}
                onChange={(e) => setInboxDesc(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", alignItems: "flex-end" }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={archiving || !selectedFile}
                onClick={handleArchiveInbox}
              >
                {archiving ? "归档中..." : "归档到项目"}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
