import type {
  ApiKeyItem,
  ArtifactDetailResponse,
  ArtifactSummary,
  AuditEventItem,
  CodeStateItem,
  CombinedProjectsResponse,
  DesktopConfigView,
  DoctorReport,
  HandoffsResponse,
  OverviewHealth,
  ScanAgentsResult,
  TeamAiDoctorResult,
  TeamAiPullResult,
  TeamAiStatusReport,
  ToolOnboardPreview,
} from "./types";

type TauriGlobal = {
  core: {
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen: <T>(
      event: string,
      handler: (ev: { payload: T }) => void,
    ) => Promise<() => void>;
  };
};

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
    __AGENTHUB_MOCK_INVOKE__?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  }
}

export async function invokeCommand<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (typeof window !== "undefined" && window.__AGENTHUB_MOCK_INVOKE__) {
    return window.__AGENTHUB_MOCK_INVOKE__<T>(cmd, args);
  }
  const tauri = typeof window !== "undefined" ? window.__TAURI__ : undefined;
  if (!tauri?.core?.invoke) {
    throw new Error("当前不在 AgentHub Desktop 原生运行时内（未检测到 Tauri IPC）");
  }
  return tauri.core.invoke<T>(cmd, args);
}

export async function listenNativeFileDrop(
  onPaths: (paths: string[]) => void,
  onHover?: (hovering: boolean) => void,
): Promise<() => void> {
  const listen = typeof window !== "undefined" ? window.__TAURI__?.event?.listen : undefined;
  if (!listen) return () => {};
  const unsubs: (() => void)[] = [];
  unsubs.push(
    await listen<{ paths?: string[] }>("tauri://drag-drop", (ev) => {
      onHover?.(false);
      if (Array.isArray(ev.payload?.paths) && ev.payload.paths.length > 0) {
        onPaths(ev.payload.paths);
      }
    }),
  );
  unsubs.push(await listen("tauri://drag-enter", () => onHover?.(true)));
  unsubs.push(await listen("tauri://drag-leave", () => onHover?.(false)));
  return () => {
    for (const fn of unsubs) fn();
  };
}

export const desktopApi = {
  getConfig: () => invokeCommand<DesktopConfigView>("get_desktop_config"),
  saveConfig: (serverUrl: string, aiMemoryUrl: string, deviceName: string) =>
    invokeCommand<DesktopConfigView>("save_desktop_config", {
      serverUrl,
      aiMemoryUrl,
      deviceName,
    }),
  saveSecretToken: (slot: "admin" | "ai_memory", token: string, preferKeychain = true) =>
    invokeCommand<{ ok: boolean; slot: string; saved_in: string }>("save_secret_token", {
      slot,
      token,
      preferKeychain,
    }),
  clearSecretToken: (slot: "admin" | "ai_memory") =>
    invokeCommand<{ ok: boolean }>("clear_secret_token", { slot }),
  getOverviewHealth: () => invokeCommand<OverviewHealth>("get_overview_health"),
  listProjectsCombined: () => invokeCommand<CombinedProjectsResponse>("list_projects_combined"),
  setProjectExcluded: (slug: string, excluded: boolean) =>
    invokeCommand<{ project: unknown }>("set_project_excluded", { slug, excluded }),
  previewLocalDirExclude: (dirPath: string) =>
    invokeCommand<{
      real_dir: string;
      marker_path: string;
      exists: boolean;
      is_pure_exclude: boolean;
      current_content: string | null;
    }>("preview_local_dir_exclude", { dirPath }),
  applyLocalDirExclude: (dirPath: string, exclude: boolean) =>
    invokeCommand<{ ok: boolean; action: string; marker_path: string }>("apply_local_dir_exclude", {
      dirPath,
      exclude,
    }),
  listHandoffs: (state: "open" | "accepted" | "all", projectFilter?: string) =>
    invokeCommand<HandoffsResponse>("list_handoffs", {
      state,
      projectFilter: projectFilter || null,
    }),
  searchArtifacts: (params: { query?: string; project?: string; category?: string; limit?: number }) =>
    invokeCommand<{ trust_level: string; security_notice: string; data: ArtifactSummary[] }>(
      "search_artifacts",
      params,
    ),
  getArtifactDetail: (artifactId: string) =>
    invokeCommand<ArtifactDetailResponse>("get_artifact_detail", { artifactId }),
  uploadArtifactFromPath: (params: {
    localPath: string;
    description: string;
    projectOverride?: string;
    category?: string;
    logicalName?: string;
  }) => invokeCommand<Record<string, unknown>>("upload_artifact_from_path", params),
  uploadArtifactBytes: (params: {
    filename: string;
    bytes: number[];
    projectSlug: string;
    description: string;
    category?: string;
  }) => invokeCommand<Record<string, unknown>>("upload_artifact_bytes", params),
  downloadArtifact: (params: {
    artifactId: string;
    version: number;
    project: string;
    logicalName: string;
  }) =>
    invokeCommand<{ ok: boolean; local_path: string; sha256: string | null; size_bytes: number }>(
      "download_artifact",
      params,
    ),
  revealInFinder: (targetPath: string) => invokeCommand<void>("reveal_in_finder", { targetPath }),
  runDoctor: () => invokeCommand<DoctorReport>("run_doctor"),
  listCodeStates: (project?: string) =>
    invokeCommand<{ code_states: CodeStateItem[] }>("list_code_states", { project: project || null }),
  listKeys: () => invokeCommand<{ keys: ApiKeyItem[] }>("list_keys"),
  createKey: (params: { label: string; toolName: string; deviceName: string; role: "agent" | "admin" }) =>
    invokeCommand<{ key: ApiKeyItem; token: string }>("create_key", params),
  revokeKey: (idOrLabel: string) => invokeCommand<{ key: ApiKeyItem }>("revoke_key", { idOrLabel }),
  saveIssuedKeyToFile: (label: string, token: string) =>
    invokeCommand<{ ok: boolean; path: string; mode: string }>("save_issued_key_to_file", { label, token }),
  listAuditEvents: (limit = 50) => invokeCommand<{ events: AuditEventItem[] }>("list_audit_events", { limit }),
  triggerBackup: (retain = 14) =>
    invokeCommand<{
      backup_dir: string;
      created_at: string;
      db_sha256: string;
      artifact_version_count: number;
    }>("trigger_backup", { retain }),
  importMarkdownBrief: (filePath: string) =>
    invokeCommand<{
      trust_level: string;
      security_notice: string;
      file_name: string;
      size_bytes: number;
      content: string;
    }>("import_markdown_brief", { filePath }),
  exportWebBrief: (params: { project: string; target: string; scope: "personal" | "company"; notes?: string }) =>
    invokeCommand<{
      ok: true;
      project: string;
      target: string;
      scope: string;
      export_path: string;
      sha256: string;
      redacted_count: number;
      capabilities: {
        display_name: string;
        supported: string[];
        unsupported: string[];
        privacy_notice: string;
      };
      markdown: string;
    }>("export_web_brief", params),
  listInboxFiles: () =>
    invokeCommand<{
      inbox_dir: string;
      files: { name: string; path: string; size_bytes: number }[];
    }>("list_inbox_files"),
  archiveInboxFile: (params: {
    filePath: string;
    project: string;
    source: string;
    description: string;
    category?: string;
    moveToProcessed?: boolean;
  }) =>
    invokeCommand<{
      ok: true;
      artifact_id: string;
      project: string;
      version: number;
      sha256: string;
      deduplicated: boolean;
      moved_to?: string;
    }>("archive_inbox_file", params),
  scanLocalAgents: (includeUninstalled = false) =>
    invokeCommand<ScanAgentsResult>("scan_local_agents", { includeUninstalled }),
  previewToolOnboard: (toolId: string) =>
    invokeCommand<ToolOnboardPreview>("preview_tool_onboard", { toolId }),
  onboardLocalAgent: (params: {
    toolId: string;
    confirm: boolean;
    aiMemoryMode: "auto_ssh" | "manual" | "skip";
    aiMemoryToken?: string;
  }) =>
    invokeCommand<{
      ok: true;
      id: string;
      display_name: string;
      backup_dir: string;
      steps_done: string[];
    }>("onboard_local_agent", params),
  disableLocalAgent: (toolId: string, confirm: boolean) =>
    invokeCommand<{
      ok: true;
      id: string;
      backup_dir: string;
      steps_done: string[];
      agenthub_key_revoked?: boolean;
    }>("disable_local_agent", { toolId, confirm }),
  getTeamAiStatus: () => invokeCommand<TeamAiStatusReport>("get_teamai_status"),
  hardenTeamAi: (applyRepo = true) =>
    invokeCommand<{
      ok: true;
      backup_dir: string;
      modified_files: string[];
      status: TeamAiStatusReport;
    }>("harden_teamai", { applyRepo }),
  syncProtocolToTeamAi: (params?: { runPull?: boolean; dryRun?: boolean }) =>
    invokeCommand<{
      ok: true;
      target_path: string;
      protocol_rev: string;
      backup_dir: string;
      pull_result?: TeamAiPullResult;
      status: TeamAiStatusReport;
    }>("sync_protocol_to_teamai", {
      runPull: params?.runPull ?? false,
      dryRun: params?.dryRun ?? false,
    }),
  pullTeamAi: (params?: { dryRun?: boolean; force?: boolean }) =>
    invokeCommand<TeamAiPullResult>("pull_teamai", {
      dryRun: params?.dryRun ?? false,
      force: params?.force ?? false,
    }),
  updateTeamAiAgents: (params: { set?: string[]; add?: string[]; remove?: string[] }) =>
    invokeCommand<{
      ok: true;
      backup_dir: string;
      enabled_agents: string[];
      disabled_agents: string[];
      status: TeamAiStatusReport;
    }>("update_teamai_agents", params),
  runTeamAiDoctor: () => invokeCommand<TeamAiDoctorResult>("run_teamai_doctor"),
};
