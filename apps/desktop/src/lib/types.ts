export type NavTab = "projects" | "tools" | "teamai" | "handoffs" | "artifacts" | "web_bridge" | "diagnostics" | "keys";

export interface DetectedAgent {
  id: string;
  display_name: string;
  category: "cli" | "ide" | "desktop" | "bot";
  level: "A" | "B" | "C" | "D";
  installed: boolean;
  detected_via: string[];
  version: string | null;
  status: "enabled" | "partial" | "not_joined" | "manual_only" | "restricted";
  registry_status: string | null;
  can_auto_onboard: boolean;
  restricted: boolean;
  wiring: {
    ai_memory_mcp: boolean;
    ai_memory_hooks: boolean;
    agenthub_mcp: boolean;
    protocol_rev: string | null;
    protocol_source?: "teamai" | "manual" | null;
    teamai_supported?: boolean;
    teamai_enabled?: boolean;
    teamai_agent_id?: string | null;
    agenthub_token_exists: boolean;
    ai_memory_token_exists: boolean;
  };
  files: {
    mcp_path: string | null;
    hooks_path: string | null;
    protocol_path: string | null;
    agenthub_token_path: string;
    ai_memory_data_dir: string;
  };
  privacy_notice: string;
  caution: string | null;
}

export interface ScanAgentsResult {
  scanned_at: string;
  device_name: string;
  summary: {
    installed_count: number;
    enabled_count: number;
    partial_count: number;
    available_count: number;
    manual_or_restricted_count: number;
  };
  agents: DetectedAgent[];
}

export interface ToolOnboardPreview {
  agent: DetectedAgent;
  will_backup_dir: string;
  planned_actions: string[];
  requires_confirm: boolean;
}

export interface DesktopConfigView {
  server_url: string;
  ai_memory_url: string;
  device_name: string;
  config_repo: string | null;
  docs_roots: Record<string, string>;
  has_admin_token: boolean;
  admin_token_source: string | null;
  has_ai_memory_token: boolean;
  ai_memory_token_source: string | null;
}

export interface OverviewHealth {
  archive: {
    url: string;
    ok: boolean;
    latency_ms: number;
    status?: {
      projects: number;
      artifacts: number;
      artifact_versions: number;
      code_states: number;
      active_keys: number;
      last_backup_at: string | null;
    } | null;
    whoami?: {
      id: string;
      label: string;
      tool_name: string;
      device_name: string;
      role: "agent" | "admin";
    } | null;
    error?: string | null;
  };
  ai_memory: {
    url: string;
    ok: boolean;
    latency_ms: number;
    projects_count?: number | null;
    error?: string | null;
  };
  teamai?: {
    installed: boolean;
    initialized: boolean;
    guardrails_ok: boolean;
  };
}

export interface TeamAiGuardrailCheck {
  id: string;
  title: string;
  expected: string;
  actual: string;
  ok: boolean;
  severity: "ok" | "warn" | "fail";
}

export interface TeamAiStatusReport {
  checked_at: string;
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  initialized: boolean;
  teamai_home: string;
  config_path: string;
  scope: string | null;
  repo: {
    remote: string | null;
    local_path: string | null;
    exists: boolean;
    branch: string | null;
    head_sha: string | null;
    dirty_files: string[];
  };
  sync: {
    last_pull: string | null;
    last_pull_rev: string | null;
    last_push: string | null;
  };
  enabled_agents: string[];
  disabled_agents: string[];
  resources: {
    rules: string[];
    skills: string[];
    agents: string[];
    docs: string[];
    mcp: string[];
    hooks: string[];
    workflows: string[];
  };
  protocol_in_repo: {
    present: boolean;
    path: string | null;
    rev: string | null;
    expected_rev: string;
    matches_expected: boolean;
  };
  guardrails: {
    compliant: boolean;
    passed_count: number;
    total_count: number;
    checks: TeamAiGuardrailCheck[];
  };
  known_agents: {
    teamai_id: string;
    agenthub_id: string | null;
    label: string;
    enabled: boolean;
    disabled: boolean;
  }[];
}

export interface TeamAiPullResult {
  ok: boolean;
  dry_run: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  ai_memory_intact: boolean;
  warnings: string[];
}

export interface TeamAiDoctorResult {
  ok: boolean;
  exit_code: number;
  summary: string;
  checks_total: number;
  checks_failed: number;
  raw_json: Record<string, unknown> | null;
  stdout: string;
}

export interface ArchiveProject {
  id: string;
  slug: string;
  git_remote: string | null;
  docs_ref: string | null;
  excluded: number;
  created_at: string;
  updated_at: string;
}

export interface AiMemoryProject {
  workspace_id?: string;
  workspace_name: string;
  project_id: string;
  project_name: string;
  page_count?: number;
  last_updated?: string;
}

export interface CombinedProjectsResponse {
  archive_projects: ArchiveProject[];
  ai_memory_projects: AiMemoryProject[];
  local_exclusions: { path: string; marker: string; status: string }[];
}

export interface HandoffItem {
  id: string;
  workspace_name: string;
  project_name: string;
  from_agent: string;
  to_agent: string | null;
  cwd: string | null;
  summary: string;
  open_questions: string[];
  next_steps: string[];
  files_touched: string[];
  state: "open" | "accepted" | "expired" | string;
  created_at: string;
  accepted_by: string | null;
  accepted_at: string | null;
}

export interface HandoffsResponse {
  trust_level: string;
  security_notice: string;
  handoffs: HandoffItem[];
}

export interface ArtifactSummary {
  id: string;
  project_id: string;
  project: string;
  git_remote: string | null;
  logical_name: string;
  description: string;
  category: string;
  tags: string[];
  source_ref: string | null;
  latest_version: number;
  sha256: string | null;
  size_bytes: number | null;
  media_type: string | null;
  source_agent: string | null;
  source_device: string | null;
  updated_at: string;
}

export interface ArtifactVersionItem {
  id: string;
  artifact_id: string;
  version: number;
  sha256: string;
  size_bytes: number;
  media_type: string;
  description: string;
  source_ref: string | null;
  source_agent: string;
  source_device: string;
  created_at: string;
}

export interface ArtifactDetailResponse {
  trust_level: string;
  security_notice: string;
  data: {
    artifact: ArtifactSummary;
    versions: ArtifactVersionItem[];
  };
}

export interface DoctorCheck {
  id: string;
  title: string;
  status: "ok" | "warn" | "fail";
  summary: string;
  details?: unknown;
}

export interface DoctorReport {
  checked_at: string;
  device_name: string;
  overall: "ok" | "warn" | "fail";
  checks: DoctorCheck[];
}

export interface CodeStateItem {
  id: string;
  project: string;
  repo_remote: string | null;
  branch: string | null;
  head_sha: string | null;
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  uncommitted: "yes" | "no" | "unknown";
  unpushed: "yes" | "no" | "unknown";
  device_name: string;
  source_agent: string;
  observed_at: string;
}

export interface ApiKeyItem {
  id: string;
  label: string;
  tool_name: string;
  device_name: string;
  role: "agent" | "admin";
  key_prefix: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface AuditEventItem {
  id: number;
  actor_id: string;
  actor_label: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: "ok" | "denied" | "error";
  detail_json: string;
  created_at: string;
}
