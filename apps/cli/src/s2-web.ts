import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  Errors,
  UNTRUSTED_DATA_NOTICE,
  assertNoSecret,
  expandHomePath,
  sanitizeProjectSlug,
  type ArtifactCategory,
} from "@agenthub/contracts";
import { ArchiveClient } from "./client.js";
import type { CliRuntimeConfig } from "./config.js";

export type WebClientTarget = "chatgpt-web" | "gemini-web" | "grok-web";

export function normalizeWebTarget(raw: string): WebClientTarget {
  const v = raw.trim().toLowerCase();
  if (v === "chatgpt" || v === "chatgpt-web") return "chatgpt-web";
  if (v === "gemini" || v === "gemini-web") return "gemini-web";
  if (v === "grok" || v === "grok-web") return "grok-web";
  throw Errors.badRequest(`不支持的网页版目标: ${raw}（可选：chatgpt-web / gemini-web / grok-web）`);
}

export const WEB_CLIENT_CAPABILITIES: Record<
  WebClientTarget,
  {
    display_name: string;
    supported: string[];
    unsupported: string[];
    privacy_notice: string;
  }
> = {
  "chatgpt-web": {
    display_name: "ChatGPT 网页版",
    supported: ["手动粘贴或上传脱敏项目简报", "生成分析报告/文档草稿后保存至 inbox/ 手动归档"],
    unsupported: ["自动读取 NAS 私有记忆", "自动回写 ai-memory 交接", "自动核对本地 Git 代码状态", "自动归档产物（无密钥）"],
    privacy_notice: "上传前确认已关闭 ChatGPT 的 “Improve the model for everyone”，且人工复核简报中不含密钥或客户个人信息。",
  },
  "gemini-web": {
    display_name: "Gemini 网页版",
    supported: ["手动粘贴或上传个人项目脱敏简报", "生成结果保存至 inbox/ 后由本机程序归档"],
    unsupported: ["公司项目简报禁止导入（V1.5 §12.2）", "自动读取 NAS 记忆", "自动回写交接", "自动校验代码状态与归档"],
    privacy_notice: "重要红线（V1.5 §12.2）：公司项目简报请勿导入 Gemini 网页版；仅限个人项目并经人工核对后使用。",
  },
  "grok-web": {
    display_name: "Grok 网页版",
    supported: ["手动粘贴或上传脱敏项目简报", "生成结果保存至 inbox/ 后由本机程序归档"],
    unsupported: ["自动读取 NAS 记忆", "自动回写交接", "自动校验代码状态", "自动归档产物（无密钥）"],
    privacy_notice: "上传前确认隐私与模型训练开关设置，且人工复核简报中不含密钥或敏感口令。",
  },
};

const EXPORT_SCRUB_PATTERNS: RegExp[] = [
  /\bah(?:key|adm)_[A-Za-z0-9_-]{8,}\b/g,
  /\baim_[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END\s+[A-Z0-9 ]*PRIVATE KEY-----/g,
  /(?:密码|口令)(?:是|为|：|:)?\s*[^\s，。,;；]+/g,
];

export function scrubSecretsForExport(text: string): { scrubbed: string; redactedCount: number } {
  let scrubbed = text;
  let redactedCount = 0;
  for (const pattern of EXPORT_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, () => {
      redactedCount += 1;
      return "[REDACTED:export-guard]";
    });
  }
  return { scrubbed, redactedCount };
}

export function exportsDirFor(config: CliRuntimeConfig): string {
  const dir = path.join(config.homeDir, ".local", "share", "agenthub", "exports");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function inboxDirFor(config: CliRuntimeConfig): string {
  const dir = path.join(config.homeDir, ".local", "share", "agenthub", "inbox");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export type ExportWebBriefResult = {
  ok: true;
  project: string;
  target: WebClientTarget;
  scope: "personal" | "company";
  export_path: string;
  sha256: string;
  redacted_count: number;
  capabilities: (typeof WEB_CLIENT_CAPABILITIES)[WebClientTarget];
  markdown: string;
};

export async function exportWebBrief(
  config: CliRuntimeConfig,
  options: {
    project: string;
    target: WebClientTarget;
    scope?: "personal" | "company";
    outPath?: string;
    aiMemoryToken?: string | null;
    extraNotes?: string;
  },
): Promise<ExportWebBriefResult> {
  const slug = sanitizeProjectSlug(options.project);
  if (!slug) throw Errors.badRequest("项目名无效");
  const scope = options.scope ?? "personal";

  // V1.5 §12.2 hard safety guardrail: block company briefs for Gemini Web
  if (options.target === "gemini-web" && scope === "company") {
    throw Errors.badRequest(
      "按 V1.5 §12.2 安全基线，禁止将公司项目简报导出给 Gemini 网页版。请改用个人项目或本地受控工具。",
    );
  }

  const caps = WEB_CLIENT_CAPABILITIES[options.target];
  const client = new ArchiveClient(config);

  // 1. Gather AgentHub archived artifacts & latest CodeState (tolerant if offline)
  let artifacts: Record<string, unknown>[] = [];
  let codeStates: Record<string, unknown>[] = [];
  let archiveSourceNote = "已连接 AgentHub 归档服务";
  try {
    const [artRes, csRes] = await Promise.all([
      client.searchArtifacts({ project: slug, limit: 20 }),
      client.listCodeStates(slug, 5),
    ]);
    artifacts = Array.isArray(artRes.data) ? (artRes.data as Record<string, unknown>[]) : [];
    codeStates = Array.isArray(csRes.code_states) ? (csRes.code_states as Record<string, unknown>[]) : [];
  } catch (err) {
    archiveSourceNote = `未拉取到 AgentHub 归档服务数据（${err instanceof Error ? err.message : "离线"}）`;
  }

  // 2. Gather ai-memory open/recent handoffs & search hits (read-only, tolerant if offline)
  const aimTok = options.aiMemoryToken ?? readDefaultAiMemoryToken(config.homeDir);
  let handoffs: Record<string, unknown>[] = [];
  let memoryPages: Record<string, unknown>[] = [];
  let aimSourceNote = "未配置 ai-memory 令牌";
  if (aimTok) {
    try {
      const mcpRes = await fetch(`${config.aiMemoryUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${aimTok}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "memory_handoff_list",
            arguments: { workspace: "default", project: slug, state: "all", limit: 5 },
          },
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (mcpRes.ok) {
        const rpc = (await mcpRes.json()) as { result?: { content?: { text?: string }[] } };
        const txt = rpc.result?.content?.[0]?.text;
        if (txt) {
          const parsed = JSON.parse(txt) as { handoffs?: Record<string, unknown>[] };
          handoffs = parsed.handoffs ?? [];
        }
      }
      const searchRes = await fetch(
        `${config.aiMemoryUrl}/api/v1/search?q=${encodeURIComponent(slug)}`,
        {
          headers: { authorization: `Bearer ${aimTok}` },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (searchRes.ok) {
        const arr = (await searchRes.json()) as Record<string, unknown>[];
        if (Array.isArray(arr)) memoryPages = arr.slice(0, 8);
      }
      aimSourceNote = "已连接 ai-memory 只读接口";
    } catch (err) {
      aimSourceNote = `未拉取到 ai-memory 数据（${err instanceof Error ? err.message : "离线"}）`;
    }
  }

  const now = new Date().toISOString();
  const lines: string[] = [
    `# AgentHub 项目简报：${slug}`,
    "",
    `- **导出时间**：${now}`,
    `- **目标网页端**：${caps.display_name}（\`${options.target}\`）`,
    `- **资料属性**：${scope === "company" ? "公司项目（请人工核对脱敏结果）" : "个人项目"}`,
    `- **数据来源状态**：${aimSourceNote}；${archiveSourceNote}`,
    "",
    `> [!IMPORTANT]`,
    `> **安全与隐私提示**：${caps.privacy_notice}`,
    `> ${UNTRUSTED_DATA_NOTICE}`,
    "",
    "## 能力边界声明（E2E-10 如实标注）",
    "",
    "**本网页版支持：**",
    ...caps.supported.map((s) => `- ${s}`),
    "",
    "**本网页版不支持：**",
    ...caps.unsupported.map((s) => `- ${s}`),
    "",
    "## 最新代码状态",
    "",
  ];

  if (codeStates.length === 0) {
    lines.push("- 暂无 `check_code_state` 观测记录（请在本机运行 `agenthub code-state <仓库路径>`）。");
  } else {
    const latest = codeStates[0];
    lines.push(
      `- **分支**：\`${String(latest.branch ?? "未知")}\``,
      `- **可取回版本**：\`${latest.recoverable_status === "confirmed" && latest.recoverable_sha ? String(latest.recoverable_sha) : "可取回版本未确认"}\``,
      `- **未提交改动**：${triLabel(String(latest.uncommitted ?? "unknown"))}`,
      `- **未推送提交**：${triLabel(String(latest.unpushed ?? "unknown"))}`,
      `- **观测设备与时间**：${String(latest.device_name ?? "unknown")} @ ${String(latest.observed_at ?? "")}`,
    );
  }

  lines.push("", "## 最近交接（ai-memory 只读摘要）", "");
  if (handoffs.length === 0) {
    lines.push("- 当前项目在 ai-memory 中暂无交接记录。");
  } else {
    for (const h of handoffs) {
      lines.push(
        `### [${String(h.state ?? "unknown")}] ${String(h.created_at ?? "")}（来源：${String(h.from_agent ?? "other")}）`,
        "",
        String(h.summary ?? ""),
        "",
      );
      const steps = Array.isArray(h.next_steps) ? h.next_steps : [];
      if (steps.length > 0) {
        lines.push("**下一步：**");
        for (const st of steps) lines.push(`- ${String(st)}`);
        lines.push("");
      }
    }
  }

  if (memoryPages.length > 0) {
    lines.push("## 相关项目记忆索引（ai-memory）", "");
    for (const p of memoryPages) {
      const title = String(p.title ?? p.path ?? p.page_path ?? "未命名页面");
      const snippet = String(p.snippet ?? p.excerpt ?? "").replace(/\s+/g, " ").slice(0, 180);
      lines.push(`- **${title}**${snippet ? `：${snippet}` : ""}`);
    }
    lines.push("");
  }

  lines.push("## 已归档产物清单（仅引用与哈希，不含正文）", "");
  if (artifacts.length === 0) {
    lines.push("- 当前项目暂无已归档产物。");
  } else {
    for (const a of artifacts) {
      const refPart = a.source_ref ? `，引用 \`${String(a.source_ref)}\`` : "";
      lines.push(
        `- **${String(a.logical_name)}**（\`v${String(a.latest_version ?? 1)}\`，分类：\`${String(a.category ?? "general")}\`${refPart}）`,
        `  - 编号：\`agenthub:${String(a.id)}@v${String(a.latest_version ?? 1)}\` · SHA-256：\`${String(a.sha256 ?? "—")}\``,
        `  - 说明：${String(a.description ?? "")}`,
      );
    }
  }

  if (options.extraNotes?.trim()) {
    lines.push("", "## 本次补充说明", "", options.extraNotes.trim());
  }

  lines.push(
    "",
    "---",
    "## 网页版产出回流指引",
    "",
    "请将网页版生成的定稿文档、结论或代码补丁保存到本机 `~/.local/share/agenthub/inbox/`，然后执行以下命令或在 **AgentHub Desktop → 云端简报** 归档到项目：",
    "",
    "```sh",
    `agenthub inbox archive ~/.local/share/agenthub/inbox/<文件名> --project ${slug} --source ${options.target} --desc "<产物说明>"`,
    "```",
    "",
  );

  const rawMarkdown = lines.join("\n");
  const { scrubbed, redactedCount } = scrubSecretsForExport(rawMarkdown);

  const stamp = now.replace(/[:.]/g, "-");
  const outPath = options.outPath
    ? path.resolve(expandHomePath(options.outPath, config.homeDir))
    : path.join(exportsDirFor(config), `${slug}-${options.target}-${stamp}.md`);

  await fsp.mkdir(path.dirname(outPath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(outPath, scrubbed, { mode: 0o600 });
  await fsp.chmod(outPath, 0o600);

  const sha256 = crypto.createHash("sha256").update(scrubbed, "utf8").digest("hex");

  return {
    ok: true,
    project: slug,
    target: options.target,
    scope,
    export_path: outPath,
    sha256,
    redacted_count: redactedCount,
    capabilities: caps,
    markdown: scrubbed,
  };
}

export type InboxEntry = {
  name: string;
  path: string;
  size_bytes: number;
  modified_at: string;
};

export function listInboxFiles(config: CliRuntimeConfig): InboxEntry[] {
  const dir = inboxDirFor(config);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const out: InboxEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const st = fs.statSync(full);
    out.push({
      name: entry.name,
      path: full,
      size_bytes: st.size,
      modified_at: st.mtime.toISOString(),
    });
  }
  out.sort((a, b) => b.modified_at.localeCompare(a.modified_at));
  return out;
}

export async function archiveFromInbox(
  config: CliRuntimeConfig,
  options: {
    filePath: string;
    project: string;
    source: WebClientTarget;
    description: string;
    category?: ArtifactCategory;
    logicalName?: string;
    moveToProcessed?: boolean;
  },
): Promise<{
  ok: true;
  source: WebClientTarget;
  project: string;
  artifact_id: string;
  logical_name: string;
  version: number;
  sha256: string;
  deduplicated: boolean;
  archived_from: string;
  moved_to?: string;
}> {
  const slug = sanitizeProjectSlug(options.project);
  if (!slug) throw Errors.badRequest("请指定有效的目标项目名");
  assertNoSecret(options.description, "description");

  const rawPath = options.filePath.trim();
  const inboxDir = inboxDirFor(config);
  const candidate = path.isAbsolute(rawPath) || rawPath.startsWith("~")
    ? path.resolve(expandHomePath(rawPath, config.homeDir))
    : fs.existsSync(path.join(inboxDir, rawPath))
      ? path.join(inboxDir, rawPath)
      : path.resolve(rawPath);

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw Errors.pathOutOfBounds(`未找到待归档的 inbox 文件: ${options.filePath}`);
  }
  const realFile = fs.realpathSync(candidate);
  const logicalName = options.logicalName?.trim() || path.basename(realFile);

  const client = new ArchiveClient(config);
  const archived = await client.archiveFile({
    realFilePath: realFile,
    projectSlug: slug,
    gitRemote: null,
    docsRef: null,
    sourceRef: `inbox:${path.basename(realFile)}`,
    logicalName,
    description: `[${options.source}] ${options.description.trim()}`,
    category: options.category ?? "report",
    tags: ["web-import", options.source],
  });

  let movedTo: string | undefined;
  if (options.moveToProcessed && realFile.startsWith(fs.realpathSync(inboxDir) + path.sep)) {
    const processedDir = path.join(inboxDir, "processed");
    fs.mkdirSync(processedDir, { recursive: true, mode: 0o700 });
    const dest = path.join(processedDir, `${Date.now()}-${path.basename(realFile)}`);
    fs.renameSync(realFile, dest);
    movedTo = dest;
  }

  return {
    ok: true,
    source: options.source,
    project: archived.artifact.project,
    artifact_id: archived.artifact.id,
    logical_name: archived.artifact.logical_name,
    version: archived.version.version,
    sha256: archived.version.sha256,
    deduplicated: archived.deduplicated,
    archived_from: realFile,
    ...(movedTo ? { moved_to: movedTo } : {}),
  };
}

function readDefaultAiMemoryToken(homeDir: string): string | null {
  if (process.env.AI_MEMORY_AUTH_TOKEN) return process.env.AI_MEMORY_AUTH_TOKEN.trim();
  for (const sub of ["ai-memory-codex", "ai-memory-cursor", "ai-memory-omp", "ai-memory-antigravity"]) {
    const p = path.join(homeDir, ".local", "share", sub, "auth-token");
    if (fs.existsSync(p)) {
      const val = fs.readFileSync(p, "utf8").trim();
      if (val) return val;
    }
  }
  return null;
}

function triLabel(value: string): string {
  if (value === "yes") return "有";
  if (value === "no") return "无";
  return "未知";
}
