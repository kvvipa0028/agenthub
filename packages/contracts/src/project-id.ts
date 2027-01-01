import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type NormalizedGitRemote = {
  /** Canonical normalized identity matching ai-memory 3.8.6, e.g. github.com/owner/repo */
  identity: string;
  /** Derived lowercase project slug, e.g. repo */
  slug: string;
  /** Raw remote URL sanitized of embedded userinfo credentials */
  sanitizedUrl: string;
};

/**
 * Normalize a Git remote URL using the same host/path rules as ai-memory 3.8.6:
 * - Strips scheme, userinfo, port, leading/trailing slashes, and trailing `.git`
 * - Lowercases host and path
 * - Supports HTTPS, HTTP, SSH URL, SCP-like (`git@host:org/repo.git`), and local `file://` or path remotes.
 */
export function normalizeGitRemote(rawUrl: string): NormalizedGitRemote | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Local file:// URL or filesystem path (common in bare-repo tests)
  if (trimmed.startsWith("file://") || trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const cleanedPath = trimmed
      .replace(/^file:\/\//i, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "");
    const segments = cleanedPath.split("/").filter(Boolean);
    if (segments.length === 0) return null;
    const slug = sanitizeProjectSlug(segments[segments.length - 1]);
    if (!slug) return null;
    const identity = `local/${segments.join("/").toLowerCase()}`;
    return {
      identity,
      slug,
      sanitizedUrl: trimmed,
    };
  }

  // SCP-style remote: [user@]host:path/to/repo.git
  const scpMatch = /^(?:([^@/\s]+)@)?([A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[2].toLowerCase();
    const rawPath = scpMatch[3]
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "");
    const segments = rawPath.split("/").filter(Boolean);
    if (segments.length === 0) return null;
    const slug = sanitizeProjectSlug(segments[segments.length - 1]);
    if (!slug) return null;
    const identity = `${host}/${segments.join("/").toLowerCase()}`;
    const sanitizedUrl = scpMatch[1] ? `${scpMatch[1].split(":")[0]}@${host}:${scpMatch[3]}` : `${host}:${scpMatch[3]}`;
    return { identity, slug, sanitizedUrl };
  }

  // Standard URL: https://, http://, ssh://, git://
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  const rawPath = parsed.pathname
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const segments = rawPath.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = sanitizeProjectSlug(segments[segments.length - 1]);
  if (!slug) return null;

  // Strip embedded password / token from URL for safe display & storage
  const safeUrl = new URL(parsed.toString());
  safeUrl.password = "";
  if (safeUrl.username && safeUrl.protocol !== "ssh:") {
    safeUrl.username = "";
  }
  return {
    identity: `${host}/${segments.join("/").toLowerCase()}`,
    slug,
    sanitizedUrl: safeUrl.toString().replace(/\/$/, ""),
  };
}

export function sanitizeProjectSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.slice(0, 128);
}

export function expandHomePath(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Convert an absolute local file path into a portable `docs_roots` reference
 * like `main:Projects/cluster/产物/report.pdf`, avoiding cloud vendor names & absolute paths.
 */
export function toPortableDocsRef(
  absPath: string,
  docsRoots: Record<string, string>,
  homeDir = os.homedir(),
): string | null {
  const resolvedTarget = tryRealpath(expandHomePath(absPath, homeDir));
  const entries = Object.entries(docsRoots)
    .map(([name, rawRoot]) => [name, tryRealpath(expandHomePath(rawRoot, homeDir))] as const)
    .sort((a, b) => b[1].length - a[1].length);

  for (const [rootName, resolvedRoot] of entries) {
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const posixRel = rel.split(path.sep).join("/");
      return `${rootName}:${posixRel}`;
    }
  }
  return null;
}

/**
 * Resolve a portable `docs_roots` reference (`main:Projects/cluster/file.pdf`)
 * back to an absolute local path on the current machine, enforcing path bounds.
 */
export function resolvePortableDocsRef(
  ref: string,
  docsRoots: Record<string, string>,
  homeDir = os.homedir(),
): string | null {
  const sepIdx = ref.indexOf(":");
  if (sepIdx <= 0) return null;
  const rootName = ref.slice(0, sepIdx).trim();
  const relPosix = ref.slice(sepIdx + 1).replace(/^\/+/, "");
  if (!rootName || !relPosix) return null;
  const rawRoot = docsRoots[rootName];
  if (!rawRoot) return null;

  const resolvedRoot = tryRealpath(expandHomePath(rawRoot, homeDir));
  const candidate = path.resolve(resolvedRoot, ...relPosix.split("/"));
  const rel = path.relative(resolvedRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  if (fs.existsSync(candidate)) {
    const realCandidate = tryRealpath(candidate);
    const realRel = path.relative(resolvedRoot, realCandidate);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return null;
    }
    return realCandidate;
  }
  return candidate;
}

export function isPortableDocsRef(value: string): boolean {
  return /^[A-Za-z0-9_-]+:[^\\]+$/.test(value.trim()) && !/^[A-Za-z]:[\\/]/.test(value.trim());
}
