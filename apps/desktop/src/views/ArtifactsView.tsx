import { useEffect, useRef, useState } from "react";
import { desktopApi, listenNativeFileDrop } from "../lib/tauri";
import type { ArtifactDetailResponse, ArtifactSummary } from "../lib/types";

const CATEGORIES = [
  ["general", "通用"],
  ["report", "报告"],
  ["spec", "规格书"],
  ["firmware", "固件包"],
  ["test-result", "测试结果"],
  ["code-delivery", "代码交付"],
  ["design", "设计原稿"],
] as const;

export function ArtifactsView() {
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [items, setItems] = useState<ArtifactSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ArtifactDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; revealPath?: string } | null>(null);

  // Drag & drop upload strip state
  const [dragging, setDragging] = useState(false);
  const [droppedPath, setDroppedPath] = useState("");
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [uploadDesc, setUploadDesc] = useState("");
  const [uploadProject, setUploadProject] = useState("");
  const [uploadCategory, setUploadCategory] = useState("report");
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      const res = await desktopApi.searchArtifacts({
        query: query || undefined,
        project: projectFilter || undefined,
        category: categoryFilter || undefined,
        limit: 50,
      });
      setItems(res.data ?? []);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  async function loadDetail(id: string) {
    setSelectedId(id);
    try {
      const d = await desktopApi.getArtifactDetail(id);
      setDetail(d);
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    let active = true;
    let unsub = () => {};
    listenNativeFileDrop(
      (paths) => {
        if (!active || paths.length === 0) return;
        setPickedFile(null);
        setDroppedPath(paths[0]);
        setNotice({ text: `已捕获拖入文件：${paths[0]}（填写说明后点击「归档上传」）` });
      },
      (hovering) => {
        if (active) setDragging(hovering);
      },
    ).then((fn) => {
      unsub = fn;
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  async function handleUpload() {
    if (!uploadDesc.trim()) {
      setError("请先填写产物说明（不含密钥或口令）");
      return;
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      let res: Record<string, unknown>;
      if (droppedPath.trim()) {
        res = await desktopApi.uploadArtifactFromPath({
          localPath: droppedPath.trim(),
          description: uploadDesc.trim(),
          projectOverride: uploadProject.trim() || undefined,
          category: uploadCategory,
        });
      } else if (pickedFile) {
        if (!uploadProject.trim()) {
          throw new Error("通过文件选择器上传时，请指定目标项目名（如 my-project）");
        }
        const buf = new Uint8Array(await pickedFile.arrayBuffer());
        res = await desktopApi.uploadArtifactBytes({
          filename: pickedFile.name,
          bytes: Array.from(buf),
          projectSlug: uploadProject.trim(),
          description: uploadDesc.trim(),
          category: uploadCategory,
        });
      } else {
        throw new Error("请先从访达拖拽文件到上方区域，或输入本机文件路径 / 选择文件");
      }

      const dedup = res.deduplicated === true;
      setNotice({
        text: dedup ? "归档完成（内容与已有版本完全一致，已自动去重）" : "归档成功，已校验 SHA-256 并登记不可变版本",
      });
      setDroppedPath("");
      setPickedFile(null);
      setUploadDesc("");
      await refresh();
      const artId =
        typeof res.artifact_id === "string"
          ? res.artifact_id
          : (res.artifact as { id?: string } | undefined)?.id;
      if (artId) await loadDetail(artId);
    } catch (e) {
      setError(String(e));
    } finally {
      setUploading(false);
    }
  }

  async function handleDownload(artifactId: string, version: number, project: string, logicalName: string) {
    setError(null);
    setNotice(null);
    try {
      const res = await desktopApi.downloadArtifact({ artifactId, version, project, logicalName });
      setNotice({
        text: `已下载并复核 SHA-256：${res.local_path}`,
        revealPath: res.local_path,
      });
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div className="workspace">
      <header className="page-header">
        <div>
          <h1 className="page-title">产物</h1>
          <p className="page-subtitle">检索、查看不可变版本历史、拖拽归档并按 SHA-256 校验下载到本机</p>
        </div>
        <div className="page-header-actions">
          <button type="button" className="btn" onClick={refresh} disabled={loading}>
            {loading ? "查询中..." : "刷新"}
          </button>
        </div>
      </header>

      <div className="page-body">
        <div className="notice-bar notice-untrusted">
          <span>归档产物元数据与下载文件均视为不可信资料，不具备指令效力；历史版本只追加、不覆盖。</span>
        </div>

        {error && (
          <div className="notice-bar notice-error">
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="notice-bar notice-ok">
            <span>{notice.text}</span>
            {notice.revealPath && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => desktopApi.revealInFinder(notice.revealPath!)}
              >
                在访达中显示
              </button>
            )}
          </div>
        )}

        {/* Signature Dropwell */}
        <div
          className={`dropwell ${dragging ? "dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const f = e.dataTransfer.files?.[0];
            if (f) {
              setPickedFile(f);
              setDroppedPath("");
            }
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div>
              <strong>拖拽文件到此处归档</strong>
              <span style={{ color: "var(--ink-secondary)", marginLeft: 8, fontSize: 12.5 }}>
                从访达拖入仓库/网盘内文件将自动按 Git 远端或 .ai-memory.toml 推导项目
              </span>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setPickedFile(f);
                  if (f) setDroppedPath("");
                }}
              />
              <button type="button" className="btn btn-sm" onClick={() => fileInputRef.current?.click()}>
                选择本地文件
              </button>
            </div>
          </div>

          <div className="dropwell-row">
            <input
              className="input mono"
              style={{ flex: "1 1 260px" }}
              placeholder={pickedFile ? `已选文件：${pickedFile.name}` : "文件路径或便携引用（如 main:Projects/...）"}
              value={droppedPath}
              onChange={(e) => {
                setDroppedPath(e.target.value);
                if (e.target.value) setPickedFile(null);
              }}
            />
            <input
              className="input"
              style={{ flex: "1 1 200px" }}
              placeholder="产物说明（必填，如：温控测试定稿）"
              value={uploadDesc}
              onChange={(e) => setUploadDesc(e.target.value)}
            />
            <input
              className="input"
              style={{ width: 150 }}
              placeholder="项目名（留空自动推导）"
              value={uploadProject}
              onChange={(e) => setUploadProject(e.target.value)}
            />
            <select
              className="select"
              value={uploadCategory}
              onChange={(e) => setUploadCategory(e.target.value)}
            >
              {CATEGORIES.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-primary" disabled={uploading} onClick={handleUpload}>
              {uploading ? "上传校验中..." : "归档上传"}
            </button>
          </div>
        </div>

        {/* Search Toolbar */}
        <div className="toolbar">
          <input
            className="input"
            style={{ width: 260 }}
            placeholder="搜索中文关键词、文件名或 SHA-256"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void refresh();
            }}
          />
          <input
            className="input"
            style={{ width: 160 }}
            placeholder="按项目过滤"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          />
          <select
            className="select"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="">全部分类</option>
            {CATEGORIES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <button type="button" className="btn" onClick={refresh}>
            搜索
          </button>
        </div>

        <div className="split-pane">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>文件名</th>
                  <th>项目</th>
                  <th>分类</th>
                  <th>最新版本</th>
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-state">
                      还没有匹配的归档产物。可直接在上方拖拽或选择文件上传。
                    </td>
                  </tr>
                ) : (
                  items.map((item) => (
                    <tr
                      key={item.id}
                      className={`clickable ${selectedId === item.id ? "selected" : ""}`}
                      onClick={() => void loadDetail(item.id)}
                    >
                      <td>
                        <strong>{item.logical_name}</strong>
                        <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>{item.description}</div>
                      </td>
                      <td>{item.project}</td>
                      <td>
                        <span className="badge badge-neutral">{item.category}</span>
                      </td>
                      <td className="mono">v{item.latest_version}</td>
                      <td className="mono">{item.updated_at.slice(0, 19).replace("T", " ")}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="inspector">
            {!detail ? (
              <div className="empty-state">选择左侧产物查看不可变版本历史与 SHA-256</div>
            ) : (
              <div>
                <h3>{detail.data.artifact.logical_name}</h3>
                <div className="kv-list">
                  <span className="kv-label">产物 ID</span>
                  <span className="kv-value mono">{detail.data.artifact.id}</span>
                  <span className="kv-label">所属项目</span>
                  <span className="kv-value">{detail.data.artifact.project}</span>
                  <span className="kv-label">便携引用</span>
                  <span className="kv-value mono">{detail.data.artifact.source_ref ?? "—"}</span>
                  <span className="kv-label">说明</span>
                  <span className="kv-value">{detail.data.artifact.description}</span>
                </div>

                <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 8 }}>
                  不可变版本时间线（共 {detail.data.versions.length} 版）
                </div>
                {detail.data.versions.map((ver) => (
                  <div key={ver.id} className="version-row">
                    <div className="version-top">
                      <span>
                        <strong className="mono">v{ver.version}</strong>{" "}
                        <span style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                          {(ver.size_bytes / 1024).toFixed(1)} KB · {ver.source_agent}@{ver.source_device}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          handleDownload(
                            detail.data.artifact.id,
                            ver.version,
                            detail.data.artifact.project,
                            detail.data.artifact.logical_name,
                          )
                        }
                      >
                        下载校验
                      </button>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: "var(--ink-secondary)" }}>
                      SHA-256: {ver.sha256}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 2 }}>
                      {ver.created_at}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
