import fs from "node:fs";
import path from "node:path";
import {
  AGENTHUB_PROTOCOL_VERSION,
  parseAiMemoryToml,
  parseProjectsYaml,
} from "@agenthub/contracts";
import { ArchiveClient } from "./client.js";
import type { CliRuntimeConfig } from "./config.js";
import { inspectTeamAi } from "./teamai.js";
import { scanLocalAgents } from "./tools-manager.js";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export type DoctorCheck = {
  id: string;
  title: string;
  status: DoctorCheckStatus;
  summary: string;
  details?: unknown;
};

export type DoctorReport = {
  checked_at: string;
  device_name: string;
  overall: DoctorCheckStatus;
  checks: DoctorCheck[];
};

export async function runDoctor(
  config: CliRuntimeConfig,
  options?: { skipRemoteProbes?: boolean },
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const home = config.homeDir;

  // 1. Protocol revision check (Codex, Grok Build, and enabled OMP/Antigravity — supports both TeamAI rules dir and manual blocks)
  const expectedRev = readExpectedProtocolRev(config.configRepoDir) ?? AGENTHUB_PROTOCOL_VERSION;
  const codexAgentsPath = path.join(home, ".codex", "AGENTS.md");
  const cursorRulePath = path.join(home, ".cursor", "rules", "agenthub-protocol.mdc");
  const ompAgentsPath = path.join(home, ".omp", "agent", "AGENTS.md");
  const ompTeamAiRulePath = path.join(home, ".omp", "agent", "rules", "agenthub-protocol.md");
  const agyRulesPath = path.join(home, ".gemini", "config", "GEMINI.md");
  const agyTeamAiRulePath = path.join(home, ".gemini", "config", "rules", "agenthub-protocol.md");
  const codexRev = extractProtocolRev(codexAgentsPath);
  const cursorRev = extractProtocolRev(cursorRulePath);
  const ompRev = extractProtocolRev(ompTeamAiRulePath) ?? extractProtocolRev(ompAgentsPath);
  const agyRev = extractProtocolRev(agyTeamAiRulePath) ?? extractProtocolRev(agyRulesPath);
  const checkedTools: Record<string, string | null> = {
    codex: codexRev,
    grok_build: cursorRev,
  };
  if (fs.existsSync(ompAgentsPath) || fs.existsSync(ompTeamAiRulePath)) checkedTools.omp = ompRev;
  if (fs.existsSync(agyRulesPath) || fs.existsSync(agyTeamAiRulePath)) checkedTools.antigravity = agyRev;
  const protoOk = Object.values(checkedTools).every((rev) => rev === expectedRev);
  checks.push({
    id: "protocol_version",
    title: "全局工作协议版本",
    status: protoOk ? "ok" : "warn",
    summary: protoOk
      ? `${Object.keys(checkedTools).join(" / ")} 均为 ${expectedRev}`
      : `期望 ${expectedRev}，实际 ${Object.entries(checkedTools).map(([k, v]) => `${k}=${v ?? "缺失"}`).join("，")}`,
    details: { expected: expectedRev, ...checkedTools },
  });

  // 2. Hooks & MCP configuration + token file 0600 permissions
  const codexHooks = fileContains(path.join(home, ".codex", "hooks.json"), "ai-memory");
  const cursorHooks = fileContains(path.join(home, ".cursor", "hooks.json"), "ai-memory");
  const codexMcpAim = fileContains(path.join(home, ".codex", "config.toml"), "ai-memory");
  const cursorMcpAim = fileContains(path.join(home, ".cursor", "mcp.json"), "ai-memory");
  const codexMcpAh = fileContains(path.join(home, ".codex", "config.toml"), "agenthub");
  const cursorMcpAh = fileContains(path.join(home, ".cursor", "mcp.json"), "agenthub");

  const tokenPermIssues = checkTokenFilePermissions(home, config.tokenFilePath);
  const wiringOk = codexHooks && cursorHooks && codexMcpAim && cursorMcpAim && codexMcpAh && cursorMcpAh;
  checks.push({
    id: "hooks_and_mcp",
    title: "Hooks、MCP 接线与凭据权限",
    status: !wiringOk || tokenPermIssues.length > 0 ? "warn" : "ok",
    summary:
      wiringOk && tokenPermIssues.length === 0
        ? "Codex 与 Grok Build 的 ai-memory/agenthub 接线完整，令牌文件均为 0600"
        : `接线状态: hooks(codex=${codexHooks},grok=${cursorHooks}), agenthub-mcp(codex=${codexMcpAh},grok=${cursorMcpAh}), 权限异常=${tokenPermIssues.length}`,
    details: {
      codex_hooks: codexHooks,
      grok_hooks: cursorHooks,
      codex_ai_memory_mcp: codexMcpAim,
      grok_ai_memory_mcp: cursorMcpAim,
      codex_agenthub_mcp: codexMcpAh,
      grok_agenthub_mcp: cursorMcpAh,
      token_perm_issues: tokenPermIssues,
    },
  });

  // 3. Cloud sync docs_roots check: existence + NO `.git` inside cloud sync dirs + `.ai-memory.toml` check
  const docsRootsEntries = Object.entries(config.docsRoots);
  const missingRoots: string[] = [];
  const strayGitDirs: string[] = [];
  for (const [name, rootPath] of docsRootsEntries) {
    if (!fs.existsSync(rootPath)) {
      missingRoots.push(`${name}:${rootPath}`);
    } else {
      findStrayGitDirs(rootPath, 4, strayGitDirs);
    }
  }

  const missingDocMarkers: { ref: string; expected_project: string; actual_project: string | null }[] = [];
  const projectsManifestPath = config.configRepoDir ? path.join(config.configRepoDir, "projects.yaml") : null;
  if (projectsManifestPath && fs.existsSync(projectsManifestPath)) {
    const manifest = parseProjectsYaml(fs.readFileSync(projectsManifestPath, "utf8"));
    for (const doc of manifest.documents) {
      const rootAbs = config.docsRoots[doc.root];
      if (!rootAbs) {
        missingDocMarkers.push({
          ref: `${doc.root}:${doc.path}`,
          expected_project: doc.project,
          actual_project: null,
        });
        continue;
      }
      const targetDir = path.join(rootAbs, doc.path);
      const markerPath = path.join(targetDir, ".ai-memory.toml");
      if (!fs.existsSync(markerPath)) {
        missingDocMarkers.push({
          ref: `${doc.root}:${doc.path}`,
          expected_project: doc.project,
          actual_project: null,
        });
      } else {
        const parsed = parseAiMemoryToml(fs.readFileSync(markerPath, "utf8"));
        if (parsed.project !== doc.project) {
          missingDocMarkers.push({
            ref: `${doc.root}:${doc.path}`,
            expected_project: doc.project,
            actual_project: parsed.project ?? null,
          });
        }
      }
    }
  }

  const docsOk = docsRootsEntries.length > 0 && missingRoots.length === 0 && strayGitDirs.length === 0 && missingDocMarkers.length === 0;
  checks.push({
    id: "docs_roots",
    title: "网盘资料目录与标记检查",
    status: strayGitDirs.length > 0 ? "fail" : docsOk ? "ok" : "warn",
    summary: docsOk
      ? `已配置 ${docsRootsEntries.length} 个资料根目录，无 .git 误入网盘，标记文件正常`
      : `缺失根目录=${missingRoots.length}，网盘内发现 .git=${strayGitDirs.length}，缺失/不匹配 .ai-memory.toml=${missingDocMarkers.length}`,
    details: {
      docs_roots: config.docsRoots,
      missing_roots: missingRoots,
      stray_git_dirs: strayGitDirs,
      missing_doc_markers: missingDocMarkers,
    },
  });

  // 4. Installed vs registered Agent tools (V1.5 §6.5, unified with `agenthub tools scan`)
  const toolScan = scanLocalAgents(config);
  const detectedTools = toolScan.agents.map((a) => a.id);
  const enabledIds = new Set(toolScan.agents.filter((a) => a.status === "enabled").map((a) => a.id));
  const availableTools = toolScan.agents
    .filter((a) => (a.status === "not_joined" || a.status === "partial") && a.can_auto_onboard)
    .map((a) => a.id);
  const testingTools = toolScan.agents
    .filter((a) => a.registry_status === "testing")
    .map((a) => a.id);

  checks.push({
    id: "tools_registry",
    title: "已安装工具与接入清单核对",
    status: availableTools.length > 0 ? "warn" : "ok",
    summary:
      availableTools.length === 0
        ? `本机检测到的可接入工具均已启用（已接入 ${enabledIds.size} 个，总计检测到 ${detectedTools.length} 个）`
        : `检测到 ${detectedTools.length} 个本机工具：已接入 ${enabledIds.size} 个，待选择接入 ${availableTools.length} 个 [${availableTools.join(", ")}]`,
    details: {
      detected: detectedTools,
      enabled: [...enabledIds],
      available_to_join: availableTools,
      testing: testingTools,
    },
  });

  // 4b. TeamAI CLI rule/skill distribution & V1.5 §5.2 safety guardrails
  const teamai = inspectTeamAi(config);
  if (!teamai.installed) {
    checks.push({
      id: "teamai",
      title: "TeamAI CLI 规则分发与安全基线",
      status: "warn",
      summary: "本机未检测到 TeamAI CLI（规则分发处于手动模式；可选安装 teamai-cli 后纳管）",
      details: { installed: false },
    });
  } else if (!teamai.initialized) {
    checks.push({
      id: "teamai",
      title: "TeamAI CLI 规则分发与安全基线",
      status: "warn",
      summary: `已检测到 TeamAI CLI v${teamai.version ?? "unknown"}，但 ~/.teamai 尚未初始化`,
      details: { installed: true, initialized: false, version: teamai.version },
    });
  } else {
    const failedGuardrails = teamai.guardrails.checks.filter((c) => !c.ok);
    const hasSevere = failedGuardrails.some((c) => c.severity === "fail");
    const protoOkInRepo = teamai.protocol_in_repo.matches_expected;
    const teamaiStatus: DoctorCheckStatus = hasSevere
      ? "fail"
      : !teamai.guardrails.compliant || !protoOkInRepo
        ? "warn"
        : "ok";
    const issues: string[] = [];
    if (!teamai.guardrails.compliant) {
      issues.push(`安全基线 ${teamai.guardrails.passed_count}/${teamai.guardrails.total_count}（待加固: ${failedGuardrails.map((g) => g.id).join(", ")}）`);
    }
    if (!protoOkInRepo) {
      issues.push(`全局协议尚未同步至 TeamAI 仓库 (期望 ${teamai.protocol_in_repo.expected_rev})`);
    }
    checks.push({
      id: "teamai",
      title: "TeamAI CLI 规则分发与安全基线",
      status: teamaiStatus,
      summary:
        issues.length === 0
          ? `TeamAI v${teamai.version ?? "unknown"} 已纳管，安全基线 ${teamai.guardrails.passed_count}/${teamai.guardrails.total_count} 全部合规，已启用分发工具 ${teamai.enabled_agents.length} 个，协议 ${teamai.protocol_in_repo.rev} 已入库`
          : `TeamAI v${teamai.version ?? "unknown"} (${teamai.repo.remote ?? teamai.repo.local_path ?? "local"})：${issues.join("；")}`,
      details: {
        version: teamai.version,
        repo: teamai.repo.remote,
        enabled_agents: teamai.enabled_agents,
        guardrails_passed: teamai.guardrails.passed_count,
        guardrails_total: teamai.guardrails.total_count,
        protocol_in_repo: teamai.protocol_in_repo,
      },
    });
  }

  // 5 & 6. Remote checks (AgentHub Archive Server + ai-memory project listing)
  if (!options?.skipRemoteProbes) {
    const client = new ArchiveClient(config);
    const health = await client.health();
    if (!health.ok) {
      checks.push({
        id: "archive_server",
        title: "AgentHub 归档服务与备份状态",
        status: "fail",
        summary: `归档服务不可达 (${config.serverUrl}): ${health.error ?? "health failed"}`,
        details: health,
      });
    } else {
      try {
        const status = await client.status();
        const lastBackup = typeof status.last_backup_at === "string" ? status.last_backup_at : null;
        const backupStale = !lastBackup || Date.now() - Date.parse(lastBackup) > 26 * 3600 * 1000;
        checks.push({
          id: "archive_server",
          title: "AgentHub 归档服务与备份状态",
          status: backupStale ? "warn" : "ok",
          summary: `服务正常 (${health.latencyMs.toFixed(1)}ms)，项目=${status.projects}，产物=${status.artifacts}，最近备份=${lastBackup ?? "暂无"}`,
          details: { latency_ms: Number(health.latencyMs.toFixed(2)), ...status, backup_stale: backupStale },
        });
      } catch (err) {
        checks.push({
          id: "archive_server",
          title: "AgentHub 归档服务与备份状态",
          status: "warn",
          summary: `健康检查正常，但认证状态查询失败: ${err instanceof Error ? err.message : String(err)}`,
          details: { latency_ms: Number(health.latencyMs.toFixed(2)) },
        });
      }
    }

    // ai-memory health + project inventory (V1.5 §7.3: surface newly auto-created projects)
    const aimCheck = await probeAiMemory(config, home);
    checks.push(aimCheck);
  }

  const overall: DoctorCheckStatus = checks.some((c) => c.status === "fail")
    ? "fail"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  return {
    checked_at: new Date().toISOString(),
    device_name: config.deviceName,
    overall,
    checks,
  };
}

async function probeAiMemory(config: CliRuntimeConfig, home: string): Promise<DoctorCheck> {
  const tokenCandidates = [
    process.env.AI_MEMORY_AUTH_TOKEN,
    readFirstLine(path.join(home, ".local", "share", "ai-memory-codex", "auth-token")),
    readFirstLine(path.join(home, ".local", "share", "ai-memory-cursor", "auth-token")),
  ].filter((t): t is string => Boolean(t));

  try {
    const t0 = performance.now();
    const healthRes = await fetch(`${config.aiMemoryUrl}/healthz`, {
      signal: AbortSignal.timeout(4000),
    });
    const latencyMs = performance.now() - t0;
    if (!healthRes.ok) {
      return {
        id: "ai_memory",
        title: "ai-memory 服务与新增项目检查",
        status: "fail",
        summary: `ai-memory 健康检查异常 (HTTP ${healthRes.status})`,
      };
    }

    let projects: string[] = [];
    if (tokenCandidates.length > 0) {
      const projRes = await fetch(`${config.aiMemoryUrl}/api/v1/projects`, {
        headers: { authorization: `Bearer ${tokenCandidates[0]}` },
        signal: AbortSignal.timeout(4000),
      });
      if (projRes.ok) {
        const body = (await projRes.json()) as
          | { projects?: { project_name?: string; project?: string; name?: string }[] }
          | { project_name?: string; project?: string; name?: string }[];
        const arr = Array.isArray(body) ? body : body.projects ?? [];
        projects = arr.map((p) => String(p.project_name ?? p.project ?? p.name ?? "")).filter(Boolean);
      }
    }

    const homeBase = path.basename(home).toLowerCase();
    const suspicious = projects.filter((p) => {
      const low = p.toLowerCase();
      return /^(downloads|desktop|tmp|scratch|home)$/.test(low) || low === homeBase;
    });
    return {
      id: "ai_memory",
      title: "ai-memory 服务与新增项目检查",
      status: suspicious.length > 0 ? "warn" : "ok",
      summary: `ai-memory 正常 (${latencyMs.toFixed(1)}ms)，已记录项目=${projects.length}${suspicious.length > 0 ? `，疑似临时目录项目: ${suspicious.join(", ")}` : ""}`,
      details: { url: config.aiMemoryUrl, latency_ms: Number(latencyMs.toFixed(2)), projects, suspicious },
    };
  } catch (err) {
    return {
      id: "ai_memory",
      title: "ai-memory 服务与新增项目检查",
      status: "warn",
      summary: `ai-memory 不可达 (${config.aiMemoryUrl}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function readExpectedProtocolRev(configRepoDir: string | null): string | null {
  if (!configRepoDir) return null;
  const protoPath = path.join(configRepoDir, "rules", "agenthub-protocol.md");
  return extractProtocolRev(protoPath);
}

function extractProtocolRev(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, "utf8");
  const match = /agenthub-protocol-rev:\s*([A-Za-z0-9._-]+)/.exec(content);
  return match ? match[1] : null;
}

function fileContains(filePath: string, needle: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  return fs.readFileSync(filePath, "utf8").includes(needle);
}

function readFirstLine(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const line = fs.readFileSync(filePath, "utf8").trim();
  return line || null;
}

function checkTokenFilePermissions(home: string, primaryTokenFile: string): string[] {
  const issues: string[] = [];
  const candidates = new Set<string>([
    primaryTokenFile,
    path.join(home, ".local", "share", "ai-memory-codex", "auth-token"),
    path.join(home, ".local", "share", "ai-memory-cursor", "auth-token"),
    path.join(home, ".local", "share", "ai-memory-omp", "auth-token"),
    path.join(home, ".local", "share", "ai-memory-antigravity", "auth-token"),
  ]);
  const agenthubShare = path.join(home, ".local", "share", "agenthub");
  if (fs.existsSync(agenthubShare)) {
    for (const entry of fs.readdirSync(agenthubShare)) {
      if (entry.endsWith(".token")) {
        candidates.add(path.join(agenthubShare, entry));
      }
    }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      issues.push(`${file} (mode=${mode.toString(8)}, expected 600)`);
    }
  }
  return issues;
}

function findStrayGitDirs(dir: string, maxDepth: number, out: string[]): void {
  if (maxDepth < 0) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git") {
      out.push(path.join(dir, entry.name));
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (entry.name === "node_modules" || entry.name === ".Trash" || entry.name.startsWith("@eaDir")) continue;
    findStrayGitDirs(path.join(dir, entry.name), maxDepth - 1, out);
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const badge = (s: DoctorCheckStatus) => (s === "ok" ? "[OK]" : s === "warn" ? "[WARN]" : "[FAIL]");
  const lines = [
    `AgentHub Doctor (${report.checked_at}) — 设备: ${report.device_name} — 总状态: ${badge(report.overall)}`,
    "----------------------------------------------------------------",
  ];
  for (const check of report.checks) {
    lines.push(`${badge(check.status)} ${check.title}: ${check.summary}`);
  }
  return lines.join("\n");
}
