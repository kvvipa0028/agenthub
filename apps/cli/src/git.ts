import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  Errors,
  expandHomePath,
  normalizeGitRemote,
  parseAiMemoryToml,
  sanitizeProjectSlug,
  type TriState,
} from "@agenthub/contracts";

/**
 * Strictly read-only Git command whitelist (V1.5 §9: check_code_state never commits, fetches, or pushes).
 */
const GIT_READONLY_WHITELIST = new Set([
  "status",
  "rev-parse",
  "rev-list",
  "diff",
  "ls-files",
  "remote",
  "ls-remote",
  "symbolic-ref",
]);

export function runReadOnlyGit(cwd: string, args: string[], timeoutMs = 5000): string {
  const sub = args[0];
  if (!sub || !GIT_READONLY_WHITELIST.has(sub)) {
    throw Errors.badRequest(`拒绝执行非只读或未白名单的 git 子命令: ${String(sub)}`);
  }
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    shell: false,
    timeout: timeoutMs,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export type GitRepoInfo = {
  topLevel: string;
  originUrl: string | null;
  upstreamUrl: string | null;
  preferredRemoteUrl: string | null;
  preferredRemoteName: "upstream" | "origin" | null;
};

export function getGitRepoInfo(dirPath: string): GitRepoInfo | null {
  let topLevel: string;
  try {
    topLevel = fs.realpathSync(runReadOnlyGit(dirPath, ["rev-parse", "--show-toplevel"]));
  } catch {
    return null;
  }

  let upstreamUrl: string | null = null;
  let originUrl: string | null = null;
  try {
    upstreamUrl = runReadOnlyGit(topLevel, ["remote", "get-url", "upstream"]) || null;
  } catch {
    upstreamUrl = null;
  }
  try {
    originUrl = runReadOnlyGit(topLevel, ["remote", "get-url", "origin"]) || null;
  } catch {
    originUrl = null;
  }

  const preferredRemoteUrl = upstreamUrl ?? originUrl;
  const preferredRemoteName = upstreamUrl ? "upstream" : originUrl ? "origin" : null;
  return { topLevel, originUrl, upstreamUrl, preferredRemoteUrl, preferredRemoteName };
}

export type CodeStateResult = {
  project: string;
  git_remote: string | null;
  repo_remote: string | null;
  branch: string | null;
  head_sha: string | null;
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  uncommitted: TriState;
  unpushed: TriState;
  device_name: string;
  observed_at: string;
  origin_reachable: boolean;
  warning?: string;
  handoff_markdown: string;
};

export function collectCodeState(
  repoPath: string,
  options: {
    deviceName: string;
    homeDir?: string;
    remoteTimeoutMs?: number;
    simulateOriginOffline?: boolean;
  },
): CodeStateResult {
  const expanded = path.resolve(expandHomePath(repoPath, options.homeDir));
  if (!fs.existsSync(expanded)) {
    throw Errors.pathOutOfBounds(`仓库路径不存在: ${repoPath}`);
  }
  const targetDir = fs.statSync(expanded).isFile() ? path.dirname(expanded) : expanded;
  const repoInfo = getGitRepoInfo(targetDir);
  if (!repoInfo) {
    throw Errors.badRequest(`路径不在 Git 仓库中: ${repoPath}`);
  }

  const observedAt = new Date().toISOString();

  // Derive project slug (prefer .ai-memory.toml inside repo if present, else upstream -> origin, else repo basename)
  let projectSlug: string | null = null;
  const markerPath = path.join(repoInfo.topLevel, ".ai-memory.toml");
  if (fs.existsSync(markerPath)) {
    const marker = parseAiMemoryToml(fs.readFileSync(markerPath, "utf8"));
    if (marker.project) projectSlug = sanitizeProjectSlug(marker.project);
  }
  const normPreferred = repoInfo.preferredRemoteUrl ? normalizeGitRemote(repoInfo.preferredRemoteUrl) : null;
  const normOrigin = repoInfo.originUrl ? normalizeGitRemote(repoInfo.originUrl) : null;
  if (!projectSlug) {
    projectSlug = normPreferred?.slug ?? sanitizeProjectSlug(path.basename(repoInfo.topLevel));
  }

  // Uncommitted check
  let uncommitted: TriState = "unknown";
  try {
    const porcelain = runReadOnlyGit(repoInfo.topLevel, ["status", "--porcelain"]);
    uncommitted = porcelain.length > 0 ? "yes" : "no";
  } catch {
    uncommitted = "unknown";
  }

  // Branch & HEAD
  let branch: string | null = null;
  try {
    branch = runReadOnlyGit(repoInfo.topLevel, ["symbolic-ref", "--short", "HEAD"]) || null;
  } catch {
    branch = null;
  }

  let headSha: string | null = null;
  try {
    headSha = runReadOnlyGit(repoInfo.topLevel, ["rev-parse", "HEAD"]) || null;
  } catch {
    headSha = null;
  }

  // Origin recoverability & unpushed verification (strictly read-only via `git ls-remote origin`)
  let recoverableStatus: "confirmed" | "unconfirmed" = "unconfirmed";
  let recoverableSha: string | null = null;
  let unpushed: TriState = "unknown";
  let originReachable = false;
  let warning: string | undefined;

  if (!repoInfo.originUrl) {
    warning = "仓库未配置 origin 远端，无法确认其他设备可取回的提交";
  } else if (options.simulateOriginOffline) {
    originReachable = false;
    unpushed = "unknown";
    warning = "origin 远端离线或不可达，可取回版本未确认，未推送状态为未知";
  } else {
    try {
      const lsOut = runReadOnlyGit(
        repoInfo.topLevel,
        ["ls-remote", "--heads", "origin"],
        options.remoteTimeoutMs ?? 5000,
      );
      originReachable = true;
      const remoteHeads = parseLsRemoteHeads(lsOut);
      const branchRef = branch ? `refs/heads/${branch}` : null;
      const matchedRemoteSha = branchRef ? remoteHeads.get(branchRef) ?? null : null;

      if (matchedRemoteSha) {
        recoverableStatus = "confirmed";
        recoverableSha = matchedRemoteSha;
        if (!headSha) {
          unpushed = "no";
        } else if (headSha === matchedRemoteSha) {
          unpushed = "no";
        } else {
          // Check if local HEAD has commits not in matchedRemoteSha
          try {
            const ahead = Number(runReadOnlyGit(repoInfo.topLevel, ["rev-list", "--count", `${matchedRemoteSha}..HEAD`]));
            unpushed = ahead > 0 ? "yes" : "no";
          } catch {
            // Remote SHA not yet fetched into local object store, so local HEAD differs from origin
            unpushed = "yes";
          }
        }
      } else if (headSha) {
        // Branch not on origin; check if exact HEAD SHA is already on any remote branch
        const matchedAny = [...remoteHeads.values()].find((sha) => sha === headSha) ?? null;
        if (matchedAny) {
          recoverableStatus = "confirmed";
          recoverableSha = matchedAny;
          unpushed = "no";
        } else {
          recoverableStatus = "unconfirmed";
          recoverableSha = null;
          unpushed = "yes";
          warning = branch
            ? `分支 ${branch} 尚未推送到 origin，其他设备当前无法取回本地提交`
            : "当前分离 HEAD 尚未推送到 origin，可取回版本未确认";
        }
      } else {
        recoverableStatus = "unconfirmed";
        recoverableSha = null;
        unpushed = "no";
      }
    } catch {
      originReachable = false;
      recoverableStatus = "unconfirmed";
      recoverableSha = null;
      unpushed = "unknown";
      warning = "无法连接 origin 远端（离线或认证受限），可取回版本未确认，未推送状态为未知";
    }
  }

  const base: Omit<CodeStateResult, "handoff_markdown"> = {
    project: projectSlug,
    git_remote: normPreferred?.identity ?? null,
    repo_remote: normOrigin?.sanitizedUrl ?? repoInfo.originUrl,
    branch,
    head_sha: headSha,
    recoverable_status: recoverableStatus,
    recoverable_sha: recoverableSha,
    uncommitted,
    unpushed,
    device_name: options.deviceName,
    observed_at: observedAt,
    origin_reachable: originReachable,
    ...(warning ? { warning } : {}),
  };

  return {
    ...base,
    handoff_markdown: renderCodeStateHandoff(base),
  };
}

function parseLsRemoteHeads(output: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha && ref && /^[a-f0-9]{40,64}$/i.test(sha)) {
      map.set(ref, sha.toLowerCase());
    }
  }
  return map;
}

function triLabel(value: TriState): string {
  if (value === "yes") return "有";
  if (value === "no") return "无";
  return "未知";
}

export function renderCodeStateHandoff(state: {
  project: string;
  repo_remote: string | null;
  branch: string | null;
  head_sha: string | null;
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  uncommitted: TriState;
  unpushed: TriState;
  device_name: string;
  observed_at: string;
  warning?: string;
}): string {
  const recoverableText =
    state.recoverable_status === "confirmed" && state.recoverable_sha
      ? `${state.recoverable_sha}（已确认可从 origin 取回）`
      : "可取回版本未确认";

  const lines = [
    `### 代码状态（由 check_code_state 只读核对）`,
    `- **项目**：\`${state.project}\``,
    `- **origin 远端**：${state.repo_remote ? `\`${state.repo_remote}\`` : "未配置"}`,
    `- **当前分支**：${state.branch ? `\`${state.branch}\`` : "detached HEAD / unborn"}`,
    `- **可取回的代码版本**：${recoverableText}`,
    `- **本机 HEAD**：${state.head_sha ? `\`${state.head_sha}\`` : "无提交"}`,
    `- **源设备有未提交改动**：${triLabel(state.uncommitted)}（设备：${state.device_name}，采集时间：${state.observed_at}）`,
    `- **源设备有未推送提交**：${triLabel(state.unpushed)}（设备：${state.device_name}，采集时间：${state.observed_at}）`,
  ];
  if (state.warning) {
    lines.push(`- **提示**：${state.warning}`);
  }
  return lines.join("\n");
}

/**
 * Render an offline-source-device view when the receiving device cannot probe the source device live (E2E-04).
 */
export function renderRemoteOfflineCodeState(lastObserved: {
  project: string;
  repo_remote: string | null;
  branch: string | null;
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  uncommitted: TriState;
  unpushed: TriState;
  device_name: string;
  observed_at: string;
}): {
  uncommitted: "unknown";
  unpushed: "unknown";
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  handoff_markdown: string;
} {
  const recoverableText =
    lastObserved.recoverable_status === "confirmed" && lastObserved.recoverable_sha
      ? lastObserved.recoverable_sha
      : "可取回版本未确认";
  const handoff_markdown = [
    `### 代码状态（源设备 ${lastObserved.device_name} 当前离线）`,
    `- **项目**：\`${lastObserved.project}\``,
    `- **可取回的代码版本**：${recoverableText}`,
    `- **源设备有未提交改动**：未知（源设备离线）`,
    `- **源设备有未推送提交**：未知（源设备离线）`,
    `- **上次历史观测（${lastObserved.observed_at}）**：未提交=${triLabel(lastObserved.uncommitted)}，未推送=${triLabel(lastObserved.unpushed)}`,
  ].join("\n");

  return {
    uncommitted: "unknown",
    unpushed: "unknown",
    recoverable_status: lastObserved.recoverable_status,
    recoverable_sha: lastObserved.recoverable_sha,
    handoff_markdown,
  };
}
