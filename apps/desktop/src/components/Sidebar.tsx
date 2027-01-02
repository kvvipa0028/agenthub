import type { NavTab, OverviewHealth } from "../lib/types";

const NAV_ITEMS: { id: NavTab; label: string }[] = [
  { id: "projects", label: "项目" },
  { id: "tools", label: "本机工具" },
  { id: "teamai", label: "TeamAI 分发" },
  { id: "handoffs", label: "交接" },
  { id: "artifacts", label: "产物" },
  { id: "web_bridge", label: "云端简报" },
  { id: "diagnostics", label: "诊断" },
  { id: "keys", label: "设备与密钥" },
];

export function Sidebar(props: {
  activeTab: NavTab;
  onSelect: (tab: NavTab) => void;
  health: OverviewHealth | null;
  openHandoffCount: number;
  availableToolsCount: number;
  teamAiNeedsAttention?: boolean;
  deviceName: string;
  onOpenSettings: () => void;
}) {
  const arch = props.health?.archive;
  const aim = props.health?.ai_memory;
  const teamai = props.health?.teamai;

  return (
    <aside className="sidebar">
      <div className="titlebar-drag" data-tauri-drag-region>
        AgentHub V1.5
      </div>
      <div className="brand-block">
        <div className="brand-title">AgentHub Desktop</div>
        <div className="brand-sub">设备：{props.deviceName} · 自托管控制台</div>
      </div>

      <nav className="nav-list" aria-label="主导航">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`nav-item ${props.activeTab === item.id ? "active" : ""}`}
            onClick={() => props.onSelect(item.id)}
          >
            <span>{item.label}</span>
            {item.id === "handoffs" && props.openHandoffCount > 0 && (
              <span className="nav-count">{props.openHandoffCount}</span>
            )}
            {item.id === "tools" && props.availableToolsCount > 0 && (
              <span className="nav-count">{props.availableToolsCount}</span>
            )}
            {item.id === "teamai" && props.teamAiNeedsAttention && (
              <span className="nav-count" style={{ background: "var(--warn-soft)", color: "var(--warn)" }}>
                !
              </span>
            )}
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="service-line">
          <span className="service-name">
            <span className={`dot ${aim?.ok ? "ok" : "fail"}`} />
            ai-memory
          </span>
          <span className="mono">{aim?.ok ? `${aim.latency_ms}ms` : "离线"}</span>
        </div>
        <div className="service-line">
          <span className="service-name">
            <span className={`dot ${arch?.ok ? "ok" : "fail"}`} />
            归档服务
          </span>
          <span className="mono">{arch?.ok ? `${arch.latency_ms}ms` : "离线"}</span>
        </div>
        <div className="service-line">
          <span className="service-name">
            <span
              className={`dot ${
                teamai?.initialized ? (teamai.guardrails_ok ? "ok" : "warn") : "warn"
              }`}
            />
            TeamAI
          </span>
          <span className="mono">
            {!teamai?.installed ? "未装" : !teamai.initialized ? "未初始化" : teamai.guardrails_ok ? "已加固" : "待加固"}
          </span>
        </div>
        <button type="button" className="btn btn-sm" onClick={props.onOpenSettings}>
          凭据与设置
        </button>
      </div>
    </aside>
  );
}
