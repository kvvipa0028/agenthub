export type AiMemoryToml = {
  server?: string;
  workspace?: string;
  project?: string;
  excluded: boolean;
};

/**
 * Parse top-level string keys from `.ai-memory.toml` (`server`, `workspace`, `project`).
 */
export function parseAiMemoryToml(content: string): AiMemoryToml {
  const result: AiMemoryToml = { excluded: false };
  let inSection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = parseTomlString(line.slice(eq + 1).trim());
    if (val === null) continue;
    if (key === "server") result.server = val;
    if (key === "workspace") result.workspace = val;
    if (key === "project") result.project = val;
  }
  if (result.server === "norecord") {
    result.excluded = true;
  }
  return result;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseTomlString(raw: string): string | null {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return null;
}

export type LocalAgentHubConfigYaml = {
  server_url?: string;
  ai_memory_url?: string;
  device_name?: string;
  config_repo?: string;
  key_file?: string;
  nas_ssh_host?: string;
  nas_ssh_port?: string;
  docs_roots: Record<string, string>;
  allowed_roots: string[];
};

export function parseLocalYaml(content: string): LocalAgentHubConfigYaml {
  const out: LocalAgentHubConfigYaml = {
    docs_roots: {},
    allowed_roots: [],
  };
  let section: "root" | "docs_roots" | "allowed_roots" = "root";
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      section = "root";
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const key = trimmed.slice(0, colon).trim();
      const value = unquoteYaml(trimmed.slice(colon + 1).trim());
      if (key === "docs_roots") {
        section = "docs_roots";
      } else if (key === "allowed_roots") {
        section = "allowed_roots";
      } else if (key === "server_url" && value) {
        out.server_url = value;
      } else if (key === "ai_memory_url" && value) {
        out.ai_memory_url = value;
      } else if (key === "device_name" && value) {
        out.device_name = value;
      } else if (key === "config_repo" && value) {
        out.config_repo = value;
      } else if (key === "key_file" && value) {
        out.key_file = value;
      } else if (key === "nas_ssh_host" && value) {
        out.nas_ssh_host = value;
      } else if (key === "nas_ssh_port" && value) {
        out.nas_ssh_port = value;
      }
      continue;
    }

    if (section === "docs_roots") {
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const k = trimmed.slice(0, colon).trim();
      const v = unquoteYaml(trimmed.slice(colon + 1).trim());
      if (k && v) out.docs_roots[k] = v;
    } else if (section === "allowed_roots" && trimmed.startsWith("-")) {
      const v = unquoteYaml(trimmed.slice(1).trim());
      if (v) out.allowed_roots.push(v);
    }
  }
  return out;
}

export type ProjectsManifestYaml = {
  record: string;
  exclude: { device?: string; path: string; reason?: string }[];
  documents: { root: string; path: string; project: string }[];
};

export function parseProjectsYaml(content: string): ProjectsManifestYaml {
  const out: ProjectsManifestYaml = {
    record: "all",
    exclude: [],
    documents: [],
  };
  let section: "root" | "exclude" | "documents" = "root";
  let current: Record<string, string> | null = null;

  const flush = () => {
    if (!current) return;
    if (section === "exclude" && current.path) {
      out.exclude.push({
        device: current.device,
        path: current.path,
        reason: current.reason,
      });
    } else if (section === "documents" && current.root && current.path && current.project) {
      out.documents.push({
        root: current.root,
        path: current.path,
        project: current.project,
      });
    }
    current = null;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      flush();
      section = "root";
      const colon = trimmed.indexOf(":");
      if (colon <= 0) continue;
      const key = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      if (key === "record" && rest) {
        out.record = unquoteYaml(rest);
      } else if (key === "exclude") {
        section = "exclude";
      } else if (key === "documents") {
        section = "documents";
      }
      continue;
    }

    if (trimmed === "[]") continue;

    if (section === "exclude" || section === "documents") {
      if (trimmed.startsWith("-")) {
        flush();
        current = {};
        const afterDash = trimmed.slice(1).trim();
        if (afterDash) {
          const colon = afterDash.indexOf(":");
          if (colon > 0) {
            current[afterDash.slice(0, colon).trim()] = unquoteYaml(afterDash.slice(colon + 1).trim());
          }
        }
      } else if (current) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          current[trimmed.slice(0, colon).trim()] = unquoteYaml(trimmed.slice(colon + 1).trim());
        }
      }
    }
  }
  flush();
  return out;
}

export type AgentRegistryEntry = {
  id: string;
  level: string;
  adapter: string;
  rules: string;
  devices: string[];
  verified_version: string;
  status: string;
};

export function parseAgentsYaml(content: string): AgentRegistryEntry[] {
  const entries: AgentRegistryEntry[] = [];
  let inAgents = false;
  let current: Record<string, string | string[]> | null = null;

  const flush = () => {
    if (!current || typeof current.id !== "string" || !current.id) return;
    entries.push({
      id: current.id,
      level: String(current.level ?? ""),
      adapter: String(current.adapter ?? ""),
      rules: String(current.rules ?? ""),
      devices: Array.isArray(current.devices) ? current.devices : [],
      verified_version: String(current.verified_version ?? ""),
      status: String(current.status ?? "testing"),
    });
    current = null;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (indent === 0) {
      flush();
      inAgents = trimmed.startsWith("agents:");
      continue;
    }
    if (!inAgents) continue;

    if (trimmed.startsWith("-")) {
      flush();
      current = {};
      const afterDash = trimmed.slice(1).trim();
      assignYamlField(current, afterDash);
    } else if (current) {
      assignYamlField(current, trimmed);
    }
  }
  flush();
  return entries;
}

function assignYamlField(target: Record<string, string | string[]>, text: string): void {
  const colon = text.indexOf(":");
  if (colon <= 0) return;
  const key = text.slice(0, colon).trim();
  const rawVal = text.slice(colon + 1).trim();
  if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
    const inner = rawVal.slice(1, -1).trim();
    target[key] = inner
      ? inner
          .split(",")
          .map((item) => unquoteYaml(item.trim()))
          .filter(Boolean)
      : [];
  } else {
    target[key] = unquoteYaml(rawVal);
  }
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYaml(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}
