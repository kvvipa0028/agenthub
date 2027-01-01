import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  AppError,
  Errors,
  type ArtifactCategory,
  type CodeStateRecordInput,
} from "@agenthub/contracts";
import type { CliRuntimeConfig } from "./config.js";

export type ArchivedArtifactResponse = {
  deduplicated: boolean;
  artifact: {
    id: string;
    project: string;
    project_id: string;
    logical_name: string;
    description: string;
    category: string;
    tags: string[];
    source_ref: string | null;
    latest_version: number;
  };
  version: {
    id: string;
    version: number;
    sha256: string;
    size_bytes: number;
    media_type: string;
    source_ref: string | null;
    created_at: string;
  };
};

export class ArchiveClient {
  constructor(private readonly config: CliRuntimeConfig) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    if (!this.config.token) {
      throw Errors.auth("本机未配置 AgentHub API 密钥（请检查 AGENTHUB_TOKEN_FILE 或 local.yaml）");
    }
    return {
      authorization: `Bearer ${this.config.token}`,
      ...extra,
    };
  }

  async health(): Promise<{ ok: boolean; latencyMs: number; payload?: Record<string, unknown>; error?: string }> {
    const t0 = performance.now();
    try {
      const res = await fetch(`${this.config.serverUrl}/health`, {
        signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 5000)),
      });
      const latencyMs = performance.now() - t0;
      const payload = (await parseJsonSafe(res)) as Record<string, unknown>;
      return { ok: res.ok && payload?.ok === true, latencyMs, payload };
    } catch (error) {
      return {
        ok: false,
        latencyMs: performance.now() - t0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async status(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", "/api/v1/status");
  }

  async whoami(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", "/api/v1/whoami");
  }

  async listProjects(): Promise<{ projects: Record<string, unknown>[] }> {
    return this.requestJson("GET", "/api/v1/projects");
  }

  /**
   * Archive a local file: compute SHA-256 -> init -> stream PUT -> commit.
   * Fails explicitly when offline (V1.5 §4.1: no local offline queue, original file untouched).
   */
  async archiveFile(params: {
    realFilePath: string;
    projectSlug: string;
    gitRemote: string | null;
    docsRef: string | null;
    sourceRef: string | null;
    logicalName: string;
    description: string;
    category?: ArtifactCategory;
    tags?: string[];
    idempotencyKey?: string;
  }): Promise<ArchivedArtifactResponse> {
    const { sha256 } = await streamFileSha256(params.realFilePath);
    const mediaType = guessMediaType(params.logicalName);

    const initRes = (await this.requestJson("POST", "/api/v1/uploads/init", {
      project_slug: params.projectSlug,
      git_remote: params.gitRemote,
      docs_ref: params.docsRef,
      logical_name: params.logicalName,
      description: params.description,
      category: params.category ?? "general",
      tags: params.tags ?? [],
      source_ref: params.sourceRef,
      media_type: mediaType,
      expected_sha256: sha256,
      ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
    })) as
      | ({ already_committed: true } & ArchivedArtifactResponse)
      | { already_committed: false; upload_id: string };

    if (initRes.already_committed) {
      return {
        deduplicated: true,
        artifact: initRes.artifact,
        version: initRes.version,
      };
    }

    // Stream file bytes directly via duplex half fetch
    const fileStream = fs.createReadStream(params.realFilePath);
    const putUrl = `${this.config.serverUrl}/api/v1/uploads/${initRes.upload_id}`;
    let putRes: Response;
    try {
      putRes = await fetch(putUrl, {
        method: "PUT",
        headers: this.authHeaders({ "content-type": "application/octet-stream" }),
        body: Readable.toWeb(fileStream) as never,
        duplex: "half",
        signal: AbortSignal.timeout(Math.max(this.config.timeoutMs, 60000)),
      } as RequestInit);
    } catch {
      throw Errors.offline();
    }
    const putJson = await parseJsonSafe(putRes);
    if (!putRes.ok) {
      throw toAppError(putRes.status, putJson);
    }

    const commitRes = (await this.requestJson("POST", `/api/v1/uploads/${initRes.upload_id}/commit`, {
      sha256,
      ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
    })) as ArchivedArtifactResponse;

    return commitRes;
  }

  async searchArtifacts(params: {
    query?: string;
    project?: string;
    category?: string;
    tag?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params.query) qs.set("query", params.query);
    if (params.project) qs.set("project", params.project);
    if (params.category) qs.set("category", params.category);
    if (params.tag) qs.set("tag", params.tag);
    if (params.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return this.requestJson("GET", `/api/v1/artifacts${suffix}`);
  }

  async getArtifactMetadata(artifactId: string): Promise<Record<string, unknown>> {
    return this.requestJson("GET", `/api/v1/artifacts/${encodeURIComponent(artifactId)}`);
  }

  async downloadArtifact(params: {
    artifactId: string;
    version?: number;
    destinationDir: string;
  }): Promise<{
    local_path: string;
    logical_name: string;
    version: number;
    sha256: string;
    size_bytes: number;
    project: string;
    source_ref: string | null;
  }> {
    const detail = (await this.getArtifactMetadata(params.artifactId)) as {
      data: {
        artifact: {
          id: string;
          project: string;
          logical_name: string;
          latest_version: number;
          source_ref: string | null;
        };
        versions: { version: number; sha256: string; size_bytes: number }[];
      };
    };
    const artifact = detail.data.artifact;
    const targetVer = params.version ?? artifact.latest_version;
    const verMeta = detail.data.versions.find((v) => v.version === targetVer);
    if (!verMeta) {
      throw Errors.notFound(`产物版本 v${targetVer} 不存在`);
    }

    const url = `${this.config.serverUrl}/api/v1/artifacts/${encodeURIComponent(params.artifactId)}/versions/${targetVer}/download`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(Math.max(this.config.timeoutMs, 60000)),
      });
    } catch {
      throw Errors.offline();
    }

    if (!res.ok) {
      throw toAppError(res.status, await parseJsonSafe(res));
    }

    const outSubDir = path.join(params.destinationDir, artifact.project, artifact.id, `v${targetVer}`);
    await fsp.mkdir(outSubDir, { recursive: true, mode: 0o755 });
    const safeName = path.basename(artifact.logical_name);
    const finalPath = path.join(outSubDir, safeName);
    const tmpPath = path.join(outSubDir, `.${safeName}.${crypto.randomBytes(4).toString("hex")}.part`);

    const hash = crypto.createHash("sha256");
    let sizeBytes = 0;
    const writer = fs.createWriteStream(tmpPath, { mode: 0o600 });
    try {
      if (!res.body) throw new Error("下载响应体为空");
      for await (const rawChunk of Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream)) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        sizeBytes += chunk.length;
        hash.update(chunk);
        if (!writer.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            writer.once("drain", resolve);
            writer.once("error", reject);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        writer.end(() => resolve());
        writer.once("error", reject);
      });
      const actualSha = hash.digest("hex");
      const headerSha = res.headers.get("x-agenthub-sha256");
      if (actualSha !== verMeta.sha256 || (headerSha && headerSha !== actualSha)) {
        await fsp.rm(tmpPath, { force: true });
        throw Errors.checksum(`下载文件 SHA-256 校验失败: expected=${verMeta.sha256}, actual=${actualSha}`);
      }
      await fsp.rename(tmpPath, finalPath);
      return {
        local_path: finalPath,
        logical_name: artifact.logical_name,
        version: targetVer,
        sha256: actualSha,
        size_bytes: sizeBytes,
        project: artifact.project,
        source_ref: artifact.source_ref,
      };
    } catch (error) {
      writer.destroy();
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async recordCodeState(input: CodeStateRecordInput): Promise<Record<string, unknown>> {
    return this.requestJson("POST", "/api/v1/code-state", input);
  }

  async listCodeStates(project?: string, limit = 20): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (project) qs.set("project", project);
    return this.requestJson("GET", `/api/v1/code-state?${qs.toString()}`);
  }

  // Admin API calls (require admin token)
  async adminListKeys(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", "/api/v1/admin/keys");
  }

  async adminCreateKey(input: { label: string; tool_name: string; device_name: string; role?: "agent" | "admin" }): Promise<Record<string, unknown>> {
    return this.requestJson("POST", "/api/v1/admin/keys", input);
  }

  async adminRevokeKey(idOrLabel: string): Promise<Record<string, unknown>> {
    return this.requestJson("POST", `/api/v1/admin/keys/${encodeURIComponent(idOrLabel)}/revoke`, {});
  }

  async adminUpsertProject(input: { slug: string; git_remote?: string | null; docs_ref?: string | null; excluded?: boolean }): Promise<Record<string, unknown>> {
    return this.requestJson("PUT", "/api/v1/admin/projects", input);
  }

  async adminTriggerBackup(retain = 14): Promise<Record<string, unknown>> {
    return this.requestJson("POST", "/api/v1/admin/backup", { retain });
  }

  private async requestJson(method: string, pathname: string, body?: unknown): Promise<any> {
    const url = `${this.config.serverUrl}${pathname}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: this.authHeaders(body !== undefined ? { "content-type": "application/json" } : undefined),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      throw Errors.offline();
    }
    const json = await parseJsonSafe(res);
    if (!res.ok) {
      throw toAppError(res.status, json);
    }
    return json;
  }
}

export async function streamFileSha256(absPath: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const stream = fs.createReadStream(absPath);
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), size };
}

async function parseJsonSafe(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function toAppError(status: number, body: any): AppError {
  const code = String(body?.error?.code ?? `HTTP_${status}`);
  const message = String(body?.error?.message ?? `请求失败 (HTTP ${status})`);
  return new AppError(code, status, message, body?.error?.details);
}

function guessMediaType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".zip": "application/zip",
    ".tar": "application/x-tar",
    ".gz": "application/gzip",
    ".bin": "application/octet-stream",
    ".hex": "text/plain; charset=utf-8",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return map[ext] ?? "application/octet-stream";
}
