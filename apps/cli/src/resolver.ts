import fs from "node:fs";
import path from "node:path";
import {
  Errors,
  expandHomePath,
  isPortableDocsRef,
  normalizeGitRemote,
  parseAiMemoryToml,
  resolvePortableDocsRef,
  sanitizeProjectSlug,
  toPortableDocsRef,
} from "@agenthub/contracts";
import { getGitRepoInfo } from "./git.js";
import type { CliRuntimeConfig } from "./config.js";

export type ResolvedArtifactTarget = {
  realFilePath: string;
  logicalName: string;
  projectSlug: string;
  gitRemote: string | null;
  sourceRef: string | null;
  docsRef: string | null;
  resolutionSource: "git_remote" | "marker";
};

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Derive project ownership purely from the file's local path (V1.5 §8.3):
 * 1. Resolve portable `docs_roots` ref (`main:Projects/...`) or local path & verify file exists.
 * 2. Reject sensitive secret/system directories and paths outside `allowedRoots` (if configured).
 * 3. Reject any directory tree marked excluded via `.ai-memory.toml` (`server = "norecord"`).
 * 4. Walk up to Git repository (`upstream` -> `origin`, matching ai-memory 3.8.6 rules).
 * 5. Outside Git (or if Git has no remote), walk up for `.ai-memory.toml` with explicit `project`
 *    (never reading `$HOME/.ai-memory.toml` as a catch-all project, per V1.5 §6.2 Rule 3).
 * 6. If neither resolves a project, refuse archiving explicitly.
 */
export function resolveArtifactTarget(
  inputPath: string,
  config: CliRuntimeConfig,
  overrideLogicalName?: string,
): ResolvedArtifactTarget {
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw Errors.pathOutOfBounds("文件路径为空或包含非法字符");
  }

  let candidatePath: string;
  if (isPortableDocsRef(trimmed)) {
    const resolvedRef = resolvePortableDocsRef(trimmed, config.docsRoots, config.homeDir);
    if (!resolvedRef) {
      throw Errors.pathOutOfBounds(`无法解析资料引用或路径越界: ${trimmed}`);
    }
    candidatePath = resolvedRef;
  } else {
    candidatePath = path.resolve(expandHomePath(trimmed, config.homeDir));
  }

  let realFile: string;
  try {
    realFile = fs.realpathSync(candidatePath);
  } catch {
    throw Errors.pathOutOfBounds(`文件不存在或不可访问: ${inputPath}`);
  }

  const stat = fs.statSync(realFile);
  if (!stat.isFile()) {
    throw Errors.pathOutOfBounds("只允许归档普通文件，不能归档目录或特殊文件");
  }

  // Block obvious sensitive directories regardless of config
  const realHome = tryRealpath(config.homeDir);
  const blockedDirs = [
    "/etc",
    "/private/etc",
    path.join(realHome, ".ssh"),
    path.join(realHome, ".gnupg"),
    path.join(realHome, ".aws"),
    path.join(realHome, ".config", "agenthub"),
    path.join(realHome, ".local", "share", "agenthub"),
  ];
  for (const blocked of blockedDirs) {
    if (isInsideDir(tryRealpath(blocked), realFile)) {
      throw Errors.pathOutOfBounds("禁止归档系统或凭据目录中的文件");
    }
  }
  const baseName = path.basename(realFile);
  if (baseName === ".env" || baseName.endsWith(".token") || baseName === "id_ed25519" || baseName === "id_rsa") {
    throw Errors.pathOutOfBounds("禁止归档凭据或私钥文件");
  }

  // If allowedRoots is explicitly set, enforce file is inside allowedRoots or docsRoots
  if (config.allowedRoots.length > 0) {
    const permitted = [
      ...config.allowedRoots.map((r) => tryRealpath(r)),
      ...Object.values(config.docsRoots).map((r) => tryRealpath(r)),
    ];
    if (!permitted.some((root) => isInsideDir(root, realFile))) {
      throw Errors.pathOutOfBounds("文件路径超出允许的工作区与资料根目录范围");
    }
  }

  const fileDir = path.dirname(realFile);

  // Check ancestor `.ai-memory.toml` markers (exclude takes absolute priority!)
  const markerScan = scanAiMemoryMarkers(fileDir, realHome);
  if (markerScan.excludedAt) {
    throw Errors.projectExcluded(path.basename(markerScan.excludedAt));
  }

  const sourceRef = toPortableDocsRef(realFile, config.docsRoots, config.homeDir);
  const docsDirRef = markerScan.markerDir
    ? toPortableDocsRef(markerScan.markerDir, config.docsRoots, config.homeDir)
    : null;

  const logicalName = overrideLogicalName ?? baseName;

  // 1) Try Git repository resolution first (upstream -> origin, matching ai-memory)
  const gitInfo = getGitRepoInfo(fileDir);
  if (gitInfo) {
    // Check marker inside repo first (if explicitly pinned inside repo, e.g., s0-synth-demo)
    if (markerScan.project && markerScan.markerDir && isInsideDir(gitInfo.topLevel, markerScan.markerDir)) {
      const slug = sanitizeProjectSlug(markerScan.project);
      if (slug) {
        const remoteNorm = gitInfo.preferredRemoteUrl ? normalizeGitRemote(gitInfo.preferredRemoteUrl) : null;
        return {
          realFilePath: realFile,
          logicalName,
          projectSlug: slug,
          gitRemote: remoteNorm?.identity ?? null,
          sourceRef,
          docsRef: docsDirRef,
          resolutionSource: "marker",
        };
      }
    }

    if (gitInfo.preferredRemoteUrl) {
      const norm = normalizeGitRemote(gitInfo.preferredRemoteUrl);
      if (norm) {
        return {
          realFilePath: realFile,
          logicalName,
          projectSlug: norm.slug,
          gitRemote: norm.identity,
          sourceRef,
          docsRef: docsDirRef,
          resolutionSource: "git_remote",
        };
      }
    }
  }

  // 2) Outside Git (or repo without remote): use `.ai-memory.toml` marker
  if (markerScan.project) {
    const slug = sanitizeProjectSlug(markerScan.project);
    if (slug) {
      return {
        realFilePath: realFile,
        logicalName,
        projectSlug: slug,
        gitRemote: null,
        sourceRef,
        docsRef: docsDirRef,
        resolutionSource: "marker",
      };
    }
  }

  throw Errors.projectUnresolved();
}

function scanAiMemoryMarkers(
  startDir: string,
  realHome: string,
): { excludedAt: string | null; project: string | null; markerDir: string | null } {
  let excludedAt: string | null = null;
  let project: string | null = null;
  let markerDir: string | null = null;

  let cur = tryRealpath(startDir);
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    const tomlPath = path.join(cur, ".ai-memory.toml");
    if (fs.existsSync(tomlPath) && fs.statSync(tomlPath).isFile()) {
      const parsed = parseAiMemoryToml(fs.readFileSync(tomlPath, "utf8"));
      if (parsed.excluded) {
        excludedAt = cur;
        break;
      }
      // V1.5 §6.2 Rule 3: Never treat $HOME/.ai-memory.toml as a project marker
      if (!project && parsed.project && cur !== realHome) {
        project = parsed.project;
        markerDir = cur;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return { excludedAt, project, markerDir };
}

/**
 * Validate and resolve a safe local download directory.
 */
export function resolveDownloadDir(requestedDir: string | undefined, config: CliRuntimeConfig): string {
  if (!requestedDir || !requestedDir.trim()) {
    fs.mkdirSync(config.downloadsDir, { recursive: true, mode: 0o700 });
    return fs.realpathSync(config.downloadsDir);
  }
  const expanded = isPortableDocsRef(requestedDir)
    ? resolvePortableDocsRef(requestedDir, config.docsRoots, config.homeDir)
    : path.resolve(expandHomePath(requestedDir, config.homeDir));

  if (!expanded) {
    throw Errors.pathOutOfBounds(`无法解析下载目录: ${requestedDir}`);
  }
  const realHome = tryRealpath(config.homeDir);
  for (const blocked of ["/etc", "/private/etc", path.join(realHome, ".ssh"), path.join(realHome, ".gnupg")]) {
    if (isInsideDir(tryRealpath(blocked), expanded)) {
      throw Errors.pathOutOfBounds("禁止下载到系统或凭据目录");
    }
  }
  if (config.allowedRoots.length > 0) {
    const permitted = [
      tryRealpath(config.downloadsDir),
      ...config.allowedRoots.map((r) => tryRealpath(r)),
      ...Object.values(config.docsRoots).map((r) => tryRealpath(r)),
    ];
    if (!permitted.some((root) => isInsideDir(root, expanded))) {
      throw Errors.pathOutOfBounds("下载目录超出允许范围");
    }
  }
  fs.mkdirSync(expanded, { recursive: true, mode: 0o755 });
  return fs.realpathSync(expanded);
}
