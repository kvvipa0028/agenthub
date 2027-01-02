import { useEffect, useState } from "react";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { desktopApi } from "./lib/tauri";
import type { DesktopConfigView, NavTab, OverviewHealth } from "./lib/types";
import { ArtifactsView } from "./views/ArtifactsView";
import { DiagnosticsView } from "./views/DiagnosticsView";
import { HandoffsView } from "./views/HandoffsView";
import { KeysView } from "./views/KeysView";
import { ProjectsView } from "./views/ProjectsView";
import { TeamAiView } from "./views/TeamAiView";
import { ToolsView } from "./views/ToolsView";
import { WebBridgeView } from "./views/WebBridgeView";

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("projects");
  const [config, setConfig] = useState<DesktopConfigView | null>(null);
  const [health, setHealth] = useState<OverviewHealth | null>(null);
  const [openHandoffs, setOpenHandoffs] = useState(0);
  const [availableTools, setAvailableTools] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);

  async function refreshShell() {
    try {
      const [cfg, h] = await Promise.all([
        desktopApi.getConfig(),
        desktopApi.getOverviewHealth(),
      ]);
      setConfig(cfg);
      setHealth(h);
      desktopApi
        .scanLocalAgents(false)
        .then((res) => setAvailableTools(res.summary.available_count + res.summary.partial_count))
        .catch(() => undefined);
      if (h.ai_memory.ok) {
        desktopApi
          .listHandoffs("open")
          .then((res) => setOpenHandoffs((res.handoffs ?? []).length))
          .catch(() => undefined);
      }
    } catch {
      // Errors surfaced per-view
    }
  }

  useEffect(() => {
    void refreshShell();
    const timer = setInterval(() => void refreshShell(), 30000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="app-shell">
      <Sidebar
        activeTab={activeTab}
        onSelect={setActiveTab}
        health={health}
        openHandoffCount={openHandoffs}
        availableToolsCount={availableTools}
        teamAiNeedsAttention={Boolean(health?.teamai?.initialized && !health.teamai.guardrails_ok)}
        deviceName={config?.device_name ?? "macbook"}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      {activeTab === "projects" && <ProjectsView />}
      {activeTab === "tools" && (
        <ToolsView onAvailableCountChange={setAvailableTools} onNavigate={setActiveTab} />
      )}
      {activeTab === "teamai" && <TeamAiView onStatusChanged={refreshShell} />}
      {activeTab === "handoffs" && <HandoffsView onOpenCountChange={setOpenHandoffs} />}
      {activeTab === "artifacts" && <ArtifactsView />}
      {activeTab === "web_bridge" && <WebBridgeView />}
      {activeTab === "diagnostics" && <DiagnosticsView />}
      {activeTab === "keys" && <KeysView />}

      {settingsOpen && config && (
        <SettingsModal
          config={config}
          onClose={() => setSettingsOpen(false)}
          onUpdated={(next) => {
            setConfig(next);
            void refreshShell();
          }}
        />
      )}
    </div>
  );
}
