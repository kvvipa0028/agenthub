import crypto from "node:crypto";
import type { Readable } from "node:stream";
import {
  Errors,
  assertNoSecret,
  wrapUntrustedData,
  type CodeStateRecordInput,
  type UploadCommitInput,
  type UploadInitInput,
} from "@agenthub/contracts";
import { generateToken, hashToken, safeEqualHex, tokenPrefix } from "./crypto.js";
import { ArchiveDatabase } from "./db.js";
import { ArtifactStorage } from "./storage.js";

export type Actor = {
  id: string;
  label: string;
  tool_name: string;
  device_name: string;
  role: "agent" | "admin";
  is_root: boolean;
};

export type ProjectRow = {
  id: string;
  slug: string;
  git_remote: string | null;
  docs_ref: string | null;
  excluded: number;
  created_at: string;
  updated_at: string;
};

export type ArtifactRow = {
  id: string;
  project_id: string;
  project_slug?: string;
  logical_name: string;
  description: string;
  category: string;
  tags_json: string;
  source_ref: string | null;
  latest_version: number;
  created_at: string;
  updated_at: string;
};

export type ArtifactVersionRow = {
  id: string;
  artifact_id: string;
  project_id: string;
  version: number;
  sha256: string;
  size_bytes: number;
  media_type: string;
  storage_rel_path: string;
  description: string;
  source_ref: string | null;
  source_agent: string;
  source_device: string;
  actor_key_id: string | null;
  idempotency_key: string | null;
  created_at: string;
};

export type UploadRow = {
  id: string;
  actor_key_id: string;
  project_id: string;
  logical_name: string;
  description: string;
  category: string;
  tags_json: string;
  source_ref: string | null;
  media_type: string;
  idempotency_key: string | null;
  expected_sha256: string | null;
  staged_rel_path: string;
  received_bytes: number;
  computed_sha256: string | null;
  status: "initiated" | "uploaded" | "committed" | "expired";
  created_at: string;
  expires_at: string;
};

export type ApiKeyRow = {
  id: string;
  label: string;
  tool_name: string;
  device_name: string;
  role: "agent" | "admin";
  key_prefix: string;
  key_hash: string;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};

export type CodeStateRow = {
  id: string;
  project_id: string;
  project_slug?: string;
  repo_remote: string | null;
  branch: string | null;
  head_sha: string | null;
  recoverable_status: "confirmed" | "unconfirmed";
  recoverable_sha: string | null;
  uncommitted: "yes" | "no" | "unknown";
  unpushed: "yes" | "no" | "unknown";
  device_name: string;
  source_agent: string;
  actor_key_id: string | null;
  observed_at: string;
  created_at: string;
};

export type ServerConfig = {
  dataDir: string;
  adminToken: string;
  tokenPepper: string;
  maxArtifactBytes?: number;
  uploadTtlMs?: number;
};

export class AgentHubService {
  readonly db: ArchiveDatabase;
  readonly storage: ArtifactStorage;
  readonly maxArtifactBytes: number;
  readonly uploadTtlMs: number;
  private readonly adminTokenHash: string;
  private readonly tokenPepper: string;

  constructor(config: ServerConfig) {
    if (!config.adminToken || config.adminToken.length < 16) {
      throw new Error("AGENTHUB_ADMIN_TOKEN 必须至少 16 位");
    }
    if (!config.tokenPepper || config.tokenPepper.length < 16) {
      throw new Error("AGENTHUB_TOKEN_PEPPER 必须至少 16 位");
    }
    this.storage = new ArtifactStorage(config.dataDir);
    this.db = new ArchiveDatabase(this.storage.dbFilePath());
    this.tokenPepper = config.tokenPepper;
    this.adminTokenHash = hashToken(config.adminToken, config.tokenPepper);
    this.maxArtifactBytes = config.maxArtifactBytes ?? 256 * 1024 * 1024;
    this.uploadTtlMs = config.uploadTtlMs ?? 30 * 60 * 1000;
  }

  close(): void {
    this.db.close();
  }

  // ==========================================================================
  // Authentication & Authorization (Single Owner + Per-Tool Revocable Keys)
  // ==========================================================================

  authenticateBearer(authHeader: string | undefined): Actor {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      this.recordAudit(null, "auth.denied", "auth", null, null, "denied", { reason: "missing_bearer" });
      throw Errors.auth("缺少 Bearer 认证令牌");
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      this.recordAudit(null, "auth.denied", "auth", null, null, "denied", { reason: "empty_bearer" });
      throw Errors.auth();
    }
    const hashed = hashToken(token, this.tokenPepper);
    if (safeEqualHex(hashed, this.adminTokenHash)) {
      return {
        id: "root",
        label: "owner-root",
        tool_name: "admin",
        device_name: "server",
        role: "admin",
        is_root: true,
      };
    }

    const row = this.db.db
      .prepare(
        `SELECT id, label, tool_name, device_name, role, key_prefix, key_hash, created_at, revoked_at, last_used_at
         FROM api_keys
         WHERE key_hash = ?`,
      )
      .get(hashed) as ApiKeyRow | undefined;

    if (!row || row.revoked_at !== null) {
      this.recordAudit(null, "auth.denied", "auth", row?.id ?? null, null, "denied", {
        reason: row ? "revoked" : "invalid",
      });
      throw Errors.auth(row ? "该密钥已被撤销" : "密钥无效");
    }

    const now = new Date().toISOString();
    this.db.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now, row.id);
    return {
      id: row.id,
      label: row.label,
      tool_name: row.tool_name,
      device_name: row.device_name,
      role: row.role,
      is_root: false,
    };
  }

  requireAdmin(actor: Actor): void {
    if (actor.role !== "admin") {
      this.recordAudit(actor, "auth.admin_denied", "admin", null, null, "denied", { role: actor.role });
      throw Errors.adminRequired();
    }
  }

  // ==========================================================================
  // Admin Key Management
  // ==========================================================================

  createApiKey(
    actor: Actor,
    input: { label: string; tool_name: string; device_name: string; role: "agent" | "admin" },
  ): { key: Omit<ApiKeyRow, "key_hash">; token: string } {
    this.requireAdmin(actor);
    const id = crypto.randomUUID();
    const token = generateToken(input.role === "admin" ? "ahadm" : "ahkey");
    const hashed = hashToken(token, this.tokenPepper);
    const prefix = tokenPrefix(token);
    const now = new Date().toISOString();

    try {
      this.db.db
        .prepare(
          `INSERT INTO api_keys (id, label, tool_name, device_name, role, key_prefix, key_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.label, input.tool_name, input.device_name, input.role, prefix, hashed, now);
    } catch (error) {
      if (String(error).includes("UNIQUE")) {
        throw Errors.conflict(`密钥名称 ${input.label} 已存在`);
      }
      throw error;
    }

    this.recordAudit(actor, "key.create", "api_key", id, null, "ok", {
      label: input.label,
      tool_name: input.tool_name,
      device_name: input.device_name,
      role: input.role,
    });

    return {
      key: {
        id,
        label: input.label,
        tool_name: input.tool_name,
        device_name: input.device_name,
        role: input.role,
        key_prefix: prefix,
        created_at: now,
        revoked_at: null,
        last_used_at: null,
      },
      token,
    };
  }

  listApiKeys(actor: Actor): Omit<ApiKeyRow, "key_hash">[] {
    this.requireAdmin(actor);
    return this.db.db
      .prepare(
        `SELECT id, label, tool_name, device_name, role, key_prefix, created_at, revoked_at, last_used_at
         FROM api_keys
         ORDER BY created_at DESC`,
      )
      .all() as unknown as Omit<ApiKeyRow, "key_hash">[];
  }

  revokeApiKey(actor: Actor, idOrLabel: string): Omit<ApiKeyRow, "key_hash"> {
    this.requireAdmin(actor);
    const row = this.db.db
      .prepare(
        `SELECT id, label, tool_name, device_name, role, key_prefix, created_at, revoked_at, last_used_at
         FROM api_keys
         WHERE id = ? OR label = ?`,
      )
      .get(idOrLabel, idOrLabel) as Omit<ApiKeyRow, "key_hash"> | undefined;

    if (!row) {
      throw Errors.notFound(`未找到密钥: ${idOrLabel}`);
    }
    const now = row.revoked_at ?? new Date().toISOString();
    if (!row.revoked_at) {
      this.db.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(now, row.id);
    }
    this.recordAudit(actor, "key.revoke", "api_key", row.id, null, "ok", { label: row.label });
    return { ...row, revoked_at: now };
  }

  // ==========================================================================
  // Projects
  // ==========================================================================

  listProjects(): ProjectRow[] {
    return this.db.db
      .prepare(
        `SELECT id, slug, git_remote, docs_ref, excluded, created_at, updated_at
         FROM projects
         ORDER BY updated_at DESC, slug ASC`,
      )
      .all() as unknown as ProjectRow[];
  }

  upsertProjectAdmin(
    actor: Actor,
    input: { slug: string; git_remote?: string | null; docs_ref?: string | null; excluded?: boolean },
  ): ProjectRow {
    this.requireAdmin(actor);
    if (input.git_remote) assertNoSecret(input.git_remote, "git_remote");
    if (input.docs_ref) assertNoSecret(input.docs_ref, "docs_ref");
    const project = this.ensureProject(input.slug, input.git_remote ?? null, input.docs_ref ?? null, input.excluded);
    this.recordAudit(actor, "project.upsert", "project", project.id, project.id, "ok", {
      slug: project.slug,
      excluded: Boolean(project.excluded),
    });
    return project;
  }

  private ensureProject(
    slug: string,
    gitRemote: string | null,
    docsRef: string | null,
    excludedOverride?: boolean,
  ): ProjectRow {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      let existing: ProjectRow | undefined;
      if (gitRemote) {
        existing = this.db.db
          .prepare("SELECT * FROM projects WHERE git_remote = ?")
          .get(gitRemote) as ProjectRow | undefined;
      }
      if (!existing) {
        existing = this.db.db.prepare("SELECT * FROM projects WHERE slug = ?").get(slug) as ProjectRow | undefined;
      }

      if (existing) {
        const nextRemote = gitRemote ?? existing.git_remote;
        const nextDocsRef = docsRef ?? existing.docs_ref;
        const nextExcluded =
          excludedOverride === undefined ? existing.excluded : excludedOverride ? 1 : 0;
        if (
          nextRemote !== existing.git_remote ||
          nextDocsRef !== existing.docs_ref ||
          nextExcluded !== existing.excluded
        ) {
          this.db.db
            .prepare(
              `UPDATE projects
               SET git_remote = ?, docs_ref = ?, excluded = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextRemote, nextDocsRef, nextExcluded, now, existing.id);
        }
        return this.db.db.prepare("SELECT * FROM projects WHERE id = ?").get(existing.id) as ProjectRow;
      }

      const id = crypto.randomUUID();
      const excluded = excludedOverride ? 1 : 0;
      this.db.db
        .prepare(
          `INSERT INTO projects (id, slug, git_remote, docs_ref, excluded, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, slug, gitRemote, docsRef, excluded, now, now);
      return this.db.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow;
    });
  }

  // ==========================================================================
  // Artifact Archiving (Staging -> SHA-256 Verify -> Immutable Version)
  // ==========================================================================

  initUpload(
    actor: Actor,
    input: UploadInitInput,
  ):
    | { already_committed: true; deduplicated: true; artifact: Record<string, unknown>; version: ArtifactVersionRow }
    | { already_committed: false; upload_id: string; expires_at: string; max_bytes: number } {
    assertNoSecret(input.logical_name, "logical_name");
    assertNoSecret(input.description, "description");
    for (const tag of input.tags) assertNoSecret(tag, "tags");
    if (input.source_ref) assertNoSecret(input.source_ref, "source_ref");

    const project = this.ensureProject(input.project_slug, input.git_remote ?? null, input.docs_ref ?? null);
    if (project.excluded) {
      this.recordAudit(actor, "artifact.archive", "project", project.id, project.id, "denied", {
        reason: "project_excluded",
      });
      throw Errors.projectExcluded(project.slug);
    }

    const actorKeyId = actor.is_root ? null : actor.id;

    // 1) Check scoped idempotency_key dedup before accepting bytes
    if (input.idempotency_key && actorKeyId) {
      const existingByIdemp = this.db.db
        .prepare(
          `SELECT * FROM artifact_versions
           WHERE actor_key_id = ? AND project_id = ? AND idempotency_key = ?`,
        )
        .get(actorKeyId, project.id, input.idempotency_key) as ArtifactVersionRow | undefined;
      if (existingByIdemp) {
        const artifact = this.getArtifactRecord(existingByIdemp.artifact_id);
        return { already_committed: true, deduplicated: true, artifact, version: existingByIdemp };
      }
    }

    // 2) Check content dedup by (project, logical_name, expected_sha256)
    if (input.expected_sha256) {
      const existingArtifact = this.db.db
        .prepare("SELECT * FROM artifacts WHERE project_id = ? AND logical_name = ?")
        .get(project.id, input.logical_name) as ArtifactRow | undefined;
      if (existingArtifact) {
        const existingVersion = this.db.db
          .prepare(
            `SELECT * FROM artifact_versions
             WHERE artifact_id = ? AND sha256 = ?
             ORDER BY version DESC LIMIT 1`,
          )
          .get(existingArtifact.id, input.expected_sha256) as ArtifactVersionRow | undefined;
        if (existingVersion) {
          return {
            already_committed: true,
            deduplicated: true,
            artifact: this.formatArtifact(existingArtifact, project.slug),
            version: existingVersion,
          };
        }
      }
    }

    const uploadId = crypto.randomUUID();
    const stagedRel = this.storage.stagingRelPath(uploadId);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.uploadTtlMs).toISOString();

    this.db.db
      .prepare(
        `INSERT INTO uploads (
           id, actor_key_id, project_id, logical_name, description, category, tags_json,
           source_ref, media_type, idempotency_key, expected_sha256, staged_rel_path,
           status, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', ?, ?)`,
      )
      .run(
        uploadId,
        actor.id,
        project.id,
        input.logical_name,
        input.description,
        input.category,
        JSON.stringify(input.tags),
        input.source_ref ?? null,
        input.media_type,
        input.idempotency_key ?? null,
        input.expected_sha256 ?? null,
        stagedRel,
        now.toISOString(),
        expiresAt,
      );

    return {
      already_committed: false,
      upload_id: uploadId,
      expires_at: expiresAt,
      max_bytes: this.maxArtifactBytes,
    };
  }

  async putUploadBytes(
    actor: Actor,
    uploadId: string,
    stream: Readable,
  ): Promise<{ upload_id: string; received_bytes: number; computed_sha256: string }> {
    const upload = this.getOwnedUpload(actor, uploadId);
    if (upload.status === "committed") {
      throw Errors.conflict("该上传已提交，不能重复覆盖");
    }
    if (upload.status === "expired" || new Date(upload.expires_at).getTime() < Date.now()) {
      throw Errors.badRequest("上传会话已过期，请重新发起");
    }

    const { bytes, sha256 } = await this.storage.writeStagingStream(
      upload.staged_rel_path,
      stream,
      this.maxArtifactBytes,
    );

    if (upload.expected_sha256 && upload.expected_sha256 !== sha256) {
      await this.storage.removeFile(upload.staged_rel_path);
      throw Errors.checksum(`上传内容 SHA-256 (${sha256}) 与声明值 (${upload.expected_sha256}) 不一致`);
    }

    this.db.db
      .prepare(
        `UPDATE uploads
         SET received_bytes = ?, computed_sha256 = ?, status = 'uploaded'
         WHERE id = ?`,
      )
      .run(bytes, sha256, upload.id);

    return { upload_id: upload.id, received_bytes: bytes, computed_sha256: sha256 };
  }

  async commitUpload(
    actor: Actor,
    uploadId: string,
    input: UploadCommitInput,
  ): Promise<{
    deduplicated: boolean;
    artifact: Record<string, unknown>;
    version: ArtifactVersionRow;
  }> {
    const upload = this.getOwnedUpload(actor, uploadId);
    if (upload.status === "expired" || new Date(upload.expires_at).getTime() < Date.now()) {
      throw Errors.badRequest("上传会话已过期，请重新发起");
    }
    if (upload.status === "initiated") {
      throw Errors.badRequest("尚未上传文件内容");
    }

    const project = this.db.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(upload.project_id) as ProjectRow | undefined;
    if (!project) throw Errors.notFound("关联项目不存在");
    if (project.excluded) throw Errors.projectExcluded(project.slug);

    const idempotencyKey = input.idempotency_key ?? upload.idempotency_key ?? null;
    const actorKeyId = actor.is_root ? null : actor.id;

    // Re-verify actual staged file on disk before commit
    if (upload.status !== "committed") {
      const diskCheck = await this.storage.sha256File(upload.staged_rel_path);
      if (diskCheck.sha256 !== input.sha256 || diskCheck.sha256 !== upload.computed_sha256) {
        throw Errors.checksum("暂存文件复核 SHA-256 失败");
      }
    }

    // Reserve next version or detect dedup inside transaction, place file safely, then finalize.
    let placedFinalRel: string | null = null;
    try {
      const committed = await this.commitWithSafeFilePlacement(actor, actorKeyId, project, upload, input.sha256, idempotencyKey, (rel) => {
        placedFinalRel = rel;
      });
      await this.storage.removeFile(upload.staged_rel_path);
      this.recordAudit(actor, "artifact.archive", "artifact", String(committed.artifact.id), project.id, "ok", {
        logical_name: upload.logical_name,
        version: committed.version.version,
        sha256: committed.version.sha256,
        deduplicated: committed.deduplicated,
      });
      return committed;
    } catch (error) {
      if (placedFinalRel) {
        try {
          await this.storage.removeFile(placedFinalRel);
        } catch {
          // Best-effort rollback of unreferenced file
        }
      }
      throw error;
    }
  }

  private async commitWithSafeFilePlacement(
    actor: Actor,
    actorKeyId: string | null,
    project: ProjectRow,
    upload: UploadRow,
    sha256: string,
    idempotencyKey: string | null,
    onPlaced: (finalRel: string) => void,
  ): Promise<{ deduplicated: boolean; artifact: Record<string, unknown>; version: ArtifactVersionRow }> {
    const now = new Date().toISOString();

    // Pre-check dedup / existing artifact & next version cleanly
    const plan = this.db.transaction(() => {
      if (idempotencyKey && actorKeyId) {
        const existingIdemp = this.db.db
          .prepare(
            `SELECT * FROM artifact_versions
             WHERE actor_key_id = ? AND project_id = ? AND idempotency_key = ?`,
          )
          .get(actorKeyId, project.id, idempotencyKey) as ArtifactVersionRow | undefined;
        if (existingIdemp) {
          this.db.db.prepare("UPDATE uploads SET status = 'committed' WHERE id = ?").run(upload.id);
          return { kind: "dedup" as const, version: existingIdemp };
        }
      }

      let artifact = this.db.db
        .prepare("SELECT * FROM artifacts WHERE project_id = ? AND logical_name = ?")
        .get(project.id, upload.logical_name) as ArtifactRow | undefined;

      if (artifact) {
        const sameHash = this.db.db
          .prepare(
            `SELECT * FROM artifact_versions
             WHERE artifact_id = ? AND sha256 = ?
             ORDER BY version DESC LIMIT 1`,
          )
          .get(artifact.id, sha256) as ArtifactVersionRow | undefined;
        if (sameHash) {
          this.db.db.prepare("UPDATE uploads SET status = 'committed' WHERE id = ?").run(upload.id);
          return { kind: "dedup" as const, version: sameHash };
        }
      }

      const artifactId = artifact?.id ?? crypto.randomUUID();
      const nextVersion = (artifact?.latest_version ?? 0) + 1;
      const finalRel = this.storage.artifactRelPath(project.id, artifactId, nextVersion, upload.logical_name);
      return { kind: "new" as const, existingArtifact: Boolean(artifact), artifactId, nextVersion, finalRel };
    });

    if (plan.kind === "dedup") {
      return {
        deduplicated: true,
        artifact: this.getArtifactRecord(plan.version.artifact_id),
        version: plan.version,
      };
    }

    // Copy to immutable version path BEFORE DB commit (COPYFILE_EXCL forbids overwriting any existing version).
    // If DB commit fails, caller removes `placedFinalRel`.
    await this.storage.placeImmutable(upload.staged_rel_path, plan.finalRel);
    onPlaced(plan.finalRel);

    const versionId = crypto.randomUUID();
    const saved = this.db.transaction(() => {
      // Re-check race condition inside BEGIN IMMEDIATE
      if (idempotencyKey && actorKeyId) {
        const existingIdemp = this.db.db
          .prepare(
            `SELECT * FROM artifact_versions
             WHERE actor_key_id = ? AND project_id = ? AND idempotency_key = ?`,
          )
          .get(actorKeyId, project.id, idempotencyKey) as ArtifactVersionRow | undefined;
        if (existingIdemp) {
          this.db.db.prepare("UPDATE uploads SET status = 'committed' WHERE id = ?").run(upload.id);
          return { deduplicated: true, version: existingIdemp };
        }
      }

      const existingArt = this.db.db
        .prepare("SELECT * FROM artifacts WHERE project_id = ? AND logical_name = ?")
        .get(project.id, upload.logical_name) as ArtifactRow | undefined;

      if (!existingArt) {
        this.db.db
          .prepare(
            `INSERT INTO artifacts (
               id, project_id, logical_name, description, category, tags_json, source_ref,
               latest_version, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            plan.artifactId,
            project.id,
            upload.logical_name,
            upload.description,
            upload.category,
            upload.tags_json,
            upload.source_ref,
            plan.nextVersion,
            now,
            now,
          );
      } else {
        if (existingArt.latest_version + 1 !== plan.nextVersion) {
          throw Errors.conflict("并发归档版本号变化，请重试");
        }
        this.db.db
          .prepare(
            `UPDATE artifacts
             SET description = ?, category = ?, tags_json = ?, source_ref = COALESCE(?, source_ref),
                 latest_version = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            upload.description || existingArt.description,
            upload.category,
            upload.tags_json,
            upload.source_ref,
            plan.nextVersion,
            now,
            existingArt.id,
          );
      }

      this.db.db
        .prepare(
          `INSERT INTO artifact_versions (
             id, artifact_id, project_id, version, sha256, size_bytes, media_type,
             storage_rel_path, description, source_ref, source_agent, source_device,
             actor_key_id, idempotency_key, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          plan.artifactId,
          project.id,
          plan.nextVersion,
          sha256,
          upload.received_bytes,
          upload.media_type,
          plan.finalRel,
          upload.description,
          upload.source_ref,
          actor.tool_name,
          actor.device_name,
          actorKeyId,
          idempotencyKey,
          now,
        );

      this.db.db.prepare("UPDATE uploads SET status = 'committed' WHERE id = ?").run(upload.id);
      this.db.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, project.id);

      const version = this.db.db
        .prepare("SELECT * FROM artifact_versions WHERE id = ?")
        .get(versionId) as ArtifactVersionRow;
      return { deduplicated: false, version };
    });

    return {
      deduplicated: saved.deduplicated,
      artifact: this.getArtifactRecord(saved.version.artifact_id),
      version: saved.version,
    };
  }

  private getOwnedUpload(actor: Actor, uploadId: string): UploadRow {
    const row = this.db.db.prepare("SELECT * FROM uploads WHERE id = ?").get(uploadId) as UploadRow | undefined;
    if (!row) throw Errors.notFound("上传会话不存在");
    if (row.actor_key_id !== actor.id && actor.role !== "admin") {
      throw Errors.auth("无权操作其他密钥创建的上传会话");
    }
    return row;
  }

  // ==========================================================================
  // Artifact Query, Metadata & Download
  // ==========================================================================

  searchArtifacts(
    actor: Actor,
    params: { query?: string; project?: string; category?: string; tag?: string; limit: number },
  ): ReturnType<typeof wrapUntrustedData<Record<string, unknown>[]>> {
    const where: string[] = [];
    const args: (string | number)[] = [];

    if (params.project) {
      where.push("p.slug = ?");
      args.push(params.project);
    }
    if (params.category) {
      where.push("a.category = ?");
      args.push(params.category);
    }
    if (params.tag) {
      where.push("a.tags_json LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLike(JSON.stringify(params.tag))}%`);
    }
    if (params.query && params.query.trim()) {
      const terms = params.query
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 8);
      for (const term of terms) {
        const pat = `%${escapeLike(term)}%`;
        where.push(
          `(a.logical_name LIKE ? ESCAPE '\\' OR a.description LIKE ? ESCAPE '\\' OR a.tags_json LIKE ? ESCAPE '\\' OR COALESCE(a.source_ref, '') LIKE ? ESCAPE '\\' OR p.slug LIKE ? ESCAPE '\\' OR v.sha256 LIKE ? ESCAPE '\\')`,
        );
        args.push(pat, pat, pat, pat, pat, pat);
      }
    }

    const sql = `
      SELECT
        a.*,
        p.slug AS project_slug,
        p.git_remote AS project_git_remote,
        v.version AS latest_ver_num,
        v.sha256 AS latest_sha256,
        v.size_bytes AS latest_size_bytes,
        v.media_type AS latest_media_type,
        v.source_agent AS latest_source_agent,
        v.source_device AS latest_source_device,
        v.created_at AS latest_created_at
      FROM artifacts a
      JOIN projects p ON p.id = a.project_id
      LEFT JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.latest_version
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY a.updated_at DESC
      LIMIT ?
    `;
    args.push(params.limit);

    const rows = this.db.db.prepare(sql).all(...args) as Record<string, unknown>[];
    const items = rows.map((r) => ({
      id: r.id,
      project_id: r.project_id,
      project: r.project_slug,
      git_remote: r.project_git_remote ?? null,
      logical_name: r.logical_name,
      description: r.description,
      category: r.category,
      tags: safeParseJsonArray(String(r.tags_json ?? "[]")),
      source_ref: r.source_ref ?? null,
      latest_version: r.latest_version,
      sha256: r.latest_sha256 ?? null,
      size_bytes: r.latest_size_bytes ?? null,
      media_type: r.latest_media_type ?? null,
      source_agent: r.latest_source_agent ?? null,
      source_device: r.latest_source_device ?? null,
      updated_at: r.updated_at,
    }));

    this.recordAudit(actor, "artifact.read", "artifact", null, null, "ok", {
      query: params.query ?? null,
      project: params.project ?? null,
      hits: items.length,
    });

    return wrapUntrustedData(items, "agenthub.artifacts.search");
  }

  getArtifactDetail(
    actor: Actor,
    artifactId: string,
  ): ReturnType<typeof wrapUntrustedData<{ artifact: Record<string, unknown>; versions: ArtifactVersionRow[] }>> {
    const artifact = this.getArtifactRecord(artifactId);
    const versions = this.db.db
      .prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC")
      .all(artifactId) as unknown as ArtifactVersionRow[];

    this.recordAudit(actor, "artifact.metadata", "artifact", artifactId, String(artifact.project_id), "ok", {
      version_count: versions.length,
    });

    return wrapUntrustedData({ artifact, versions }, "agenthub.artifacts.metadata");
  }

  openArtifactDownload(
    actor: Actor,
    artifactId: string,
    versionNumber?: number,
  ): {
    artifact: Record<string, unknown>;
    version: ArtifactVersionRow;
    stream: Readable;
  } {
    const artifact = this.getArtifactRecord(artifactId);
    const targetVer = versionNumber ?? Number(artifact.latest_version);
    const version = this.db.db
      .prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?")
      .get(artifactId, targetVer) as ArtifactVersionRow | undefined;

    if (!version) {
      throw Errors.notFound(`产物版本 v${targetVer} 不存在`);
    }
    const stream = this.storage.createReadStream(version.storage_rel_path);
    this.recordAudit(actor, "artifact.download", "artifact_version", version.id, version.project_id, "ok", {
      artifact_id: artifactId,
      version: version.version,
      sha256: version.sha256,
    });
    return { artifact, version, stream };
  }

  private getArtifactRecord(artifactId: string): Record<string, unknown> {
    const row = this.db.db
      .prepare(
        `SELECT a.*, p.slug AS project_slug
         FROM artifacts a
         JOIN projects p ON p.id = a.project_id
         WHERE a.id = ?`,
      )
      .get(artifactId) as (ArtifactRow & { project_slug: string }) | undefined;
    if (!row) throw Errors.notFound("产物不存在");
    return this.formatArtifact(row, row.project_slug);
  }

  private formatArtifact(row: ArtifactRow, projectSlug: string): Record<string, unknown> {
    return {
      id: row.id,
      project_id: row.project_id,
      project: projectSlug,
      logical_name: row.logical_name,
      description: row.description,
      category: row.category,
      tags: safeParseJsonArray(row.tags_json),
      source_ref: row.source_ref,
      latest_version: row.latest_version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // ==========================================================================
  // CodeState Observations
  // ==========================================================================

  recordCodeState(actor: Actor, input: CodeStateRecordInput): CodeStateRow & { project: string } {
    if (input.repo_remote) assertNoSecret(input.repo_remote, "repo_remote");
    const project = this.ensureProject(input.project_slug, input.git_remote ?? null, null);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const actorKeyId = actor.is_root ? null : actor.id;

    this.db.db
      .prepare(
        `INSERT INTO code_states (
           id, project_id, repo_remote, branch, head_sha, recoverable_status, recoverable_sha,
           uncommitted, unpushed, device_name, source_agent, actor_key_id, observed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        project.id,
        input.repo_remote ?? null,
        input.branch ?? null,
        input.head_sha ?? null,
        input.recoverable_status,
        input.recoverable_sha ?? null,
        input.uncommitted,
        input.unpushed,
        input.device_name,
        actor.tool_name,
        actorKeyId,
        input.observed_at,
        now,
      );

    this.recordAudit(actor, "code_state.record", "code_state", id, project.id, "ok", {
      branch: input.branch ?? null,
      recoverable_status: input.recoverable_status,
      uncommitted: input.uncommitted,
      unpushed: input.unpushed,
    });

    const row = this.db.db.prepare("SELECT * FROM code_states WHERE id = ?").get(id) as CodeStateRow;
    return { ...row, project: project.slug };
  }

  listCodeStates(projectSlug?: string, limit = 20): (CodeStateRow & { project: string })[] {
    const sql = projectSlug
      ? `SELECT cs.*, p.slug AS project
         FROM code_states cs JOIN projects p ON p.id = cs.project_id
         WHERE p.slug = ?
         ORDER BY cs.observed_at DESC LIMIT ?`
      : `SELECT cs.*, p.slug AS project
         FROM code_states cs JOIN projects p ON p.id = cs.project_id
         ORDER BY cs.observed_at DESC LIMIT ?`;
    const rows = projectSlug
      ? this.db.db.prepare(sql).all(projectSlug, limit)
      : this.db.db.prepare(sql).all(limit);
    return rows as unknown as (CodeStateRow & { project: string })[];
  }

  // ==========================================================================
  // Status, Audit, Backup & Cleanup
  // ==========================================================================

  getStatus(): Record<string, unknown> {
    const count = (table: string): number =>
      Number((this.db.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
    const lastBackup = this.db.db
      .prepare("SELECT value FROM server_meta WHERE key = 'last_backup_at'")
      .get() as { value: string } | undefined;

    return {
      ok: true,
      service: "agenthub-archive",
      version: "1.5.0",
      projects: count("projects"),
      artifacts: count("artifacts"),
      artifact_versions: count("artifact_versions"),
      code_states: count("code_states"),
      active_keys: Number(
        (this.db.db.prepare("SELECT COUNT(*) AS c FROM api_keys WHERE revoked_at IS NULL").get() as { c: number }).c,
      ),
      last_backup_at: lastBackup?.value ?? null,
    };
  }

  listAuditEvents(actor: Actor, limit = 50): Record<string, unknown>[] {
    this.requireAdmin(actor);
    return this.db.db
      .prepare("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
  }

  async triggerBackup(
    actor: Actor,
    options?: { outDir?: string; retain?: number },
  ): Promise<{ backup_dir: string; created_at: string; db_sha256: string; artifact_version_count: number }> {
    this.requireAdmin(actor);
    const result = await this.storage.createBackup(this.db, options);
    const now = result.manifest.created_at;
    this.db.db
      .prepare(
        `INSERT INTO server_meta (key, value, updated_at) VALUES ('last_backup_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(now, now);
    this.recordAudit(actor, "backup.create", "backup", null, null, "ok", {
      artifact_version_count: result.manifest.artifact_version_count,
      db_sha256: result.manifest.db_sha256,
    });
    return {
      backup_dir: result.backupDir,
      created_at: result.manifest.created_at,
      db_sha256: result.manifest.db_sha256,
      artifact_version_count: result.manifest.artifact_version_count,
    };
  }

  async sweepExpiredUploads(): Promise<number> {
    const now = new Date().toISOString();
    const expired = this.db.db
      .prepare(
        `SELECT id, staged_rel_path FROM uploads
         WHERE status IN ('initiated', 'uploaded') AND expires_at < ?`,
      )
      .all(now) as { id: string; staged_rel_path: string }[];
    for (const item of expired) {
      await this.storage.removeFile(item.staged_rel_path);
      this.db.db.prepare("UPDATE uploads SET status = 'expired' WHERE id = ?").run(item.id);
    }
    return expired.length;
  }

  recordAudit(
    actor: Actor | null,
    action: string,
    resourceType: string,
    resourceId: string | null,
    projectId: string | null,
    outcome: "ok" | "denied" | "error",
    detail: Record<string, unknown>,
  ): void {
    const now = new Date().toISOString();
    this.db.db
      .prepare(
        `INSERT INTO audit_events (actor_id, actor_label, action, resource_type, resource_id, project_id, outcome, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        actor?.id ?? "anonymous",
        actor?.label ?? "anonymous",
        action,
        resourceType,
        resourceId,
        projectId,
        outcome,
        JSON.stringify(detail),
        now,
      );
  }
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

function safeParseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
