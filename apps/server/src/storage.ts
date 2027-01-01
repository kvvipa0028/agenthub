import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { Errors } from "@agenthub/contracts";
import { ArchiveDatabase, verifySqliteIntegrity } from "./db.js";

export type BackupManifestEntry = {
  version_id: string;
  artifact_id: string;
  project_id: string;
  version: number;
  storage_rel_path: string;
  sha256: string;
  size_bytes: number;
};

export type BackupManifest = {
  format: "agenthub-backup-v1.5";
  created_at: string;
  db_file: string;
  db_sha256: string;
  artifact_version_count: number;
  artifacts: BackupManifestEntry[];
};

export class ArtifactStorage {
  readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir);
    for (const sub of ["db", "artifacts", "inbox", "exports", "backups", "tmp"]) {
      fs.mkdirSync(path.join(this.rootDir, sub), { recursive: true, mode: 0o700 });
    }
  }

  dbFilePath(): string {
    return path.join(this.rootDir, "db", "agenthub.sqlite");
  }

  backupsDir(): string {
    return path.join(this.rootDir, "backups");
  }

  /**
   * Resolve a relative storage path strictly inside `rootDir`, preventing traversal.
   */
  resolveInsideData(relPath: string): string {
    if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
      throw Errors.pathOutOfBounds("非法的存储相对路径");
    }
    const normalized = path.posix.normalize(relPath.replace(/\\/g, "/"));
    if (normalized === "." || normalized.startsWith("..") || normalized.includes("/../")) {
      throw Errors.pathOutOfBounds("存储路径越界");
    }
    const abs = path.resolve(this.rootDir, ...normalized.split("/"));
    const rel = path.relative(this.rootDir, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw Errors.pathOutOfBounds("存储路径越界");
    }
    return abs;
  }

  stagingRelPath(uploadId: string): string {
    if (!/^[a-f0-9-]{36}$/i.test(uploadId)) {
      throw Errors.badRequest("非法的 upload_id");
    }
    return path.posix.join("tmp", `${uploadId}.part`);
  }

  artifactRelPath(projectId: string, artifactId: string, version: number, logicalName: string): string {
    const safeName = sanitizeFilename(logicalName);
    return path.posix.join("artifacts", projectId, artifactId, `v${version}`, safeName);
  }

  /**
   * Stream upload bytes into `tmp/<uploadId>.part` while hashing SHA-256 and enforcing size cap.
   */
  async writeStagingStream(
    stagedRelPath: string,
    stream: Readable,
    maxBytes: number,
  ): Promise<{ bytes: number; sha256: string }> {
    const absPath = this.resolveInsideData(stagedRelPath);
    await fsp.mkdir(path.dirname(absPath), { recursive: true, mode: 0o700 });
    const hash = crypto.createHash("sha256");
    let bytes = 0;

    const out = fs.createWriteStream(absPath, { flags: "w", mode: 0o600 });
    try {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        bytes += chunk.length;
        if (bytes > maxBytes) {
          out.destroy();
          await safeUnlink(absPath);
          throw Errors.payloadTooLarge(maxBytes);
        }
        hash.update(chunk);
        if (!out.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            out.once("drain", resolve);
            out.once("error", reject);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end(() => resolve());
        out.once("error", reject);
      });
      await fsp.chmod(absPath, 0o600);
      return { bytes, sha256: hash.digest("hex") };
    } catch (error) {
      out.destroy();
      await safeUnlink(absPath);
      throw error;
    }
  }

  /**
   * Place staged blob into its immutable final destination without ever overwriting an existing version.
   */
  async placeImmutable(stagedRelPath: string, finalRelPath: string): Promise<string> {
    const stagedAbs = this.resolveInsideData(stagedRelPath);
    const finalAbs = this.resolveInsideData(finalRelPath);
    await fsp.mkdir(path.dirname(finalAbs), { recursive: true, mode: 0o700 });
    // COPYFILE_EXCL guarantees an existing immutable version can NEVER be overwritten.
    try {
      await fsp.copyFile(stagedAbs, finalAbs, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw Errors.conflict("目标产物版本已存在，禁止覆盖不可变版本");
      }
      throw error;
    }
    await fsp.chmod(finalAbs, 0o400);
    return finalAbs;
  }

  async removeFile(relPath: string): Promise<void> {
    const abs = this.resolveInsideData(relPath);
    await safeUnlink(abs);
  }

  async sha256File(relPath: string): Promise<{ sha256: string; size: number }> {
    const abs = this.resolveInsideData(relPath);
    return computeFileSha256(abs);
  }

  createReadStream(relPath: string): fs.ReadStream {
    const abs = this.resolveInsideData(relPath);
    if (!fs.existsSync(abs)) {
      throw Errors.notFound("产物原件在磁盘上缺失");
    }
    return fs.createReadStream(abs);
  }

  /**
   * Point-in-time consistent hot backup:
   * 1) SQLite `VACUUM INTO` snapshot (never copies live DB + WAL)
   * 2) Copies every committed artifact version referenced by the snapshot DB and verifies SHA-256
   * 3) Emits `manifest.json` with DB SHA-256 + every artifact SHA-256.
   */
  async createBackup(
    archiveDb: ArchiveDatabase,
    options?: { outDir?: string; retain?: number },
  ): Promise<{ backupDir: string; manifest: BackupManifest }> {
    const baseBackupsDir = options?.outDir ? path.resolve(options.outDir) : this.backupsDir();
    await fsp.mkdir(baseBackupsDir, { recursive: true, mode: 0o700 });

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const uniqueSuffix = crypto.randomBytes(3).toString("hex");
    const backupDir = path.join(baseBackupsDir, `agenthub-backup-${stamp}-${uniqueSuffix}`);
    await fsp.mkdir(backupDir, { recursive: true, mode: 0o700 });

    const snapDbPath = path.join(backupDir, "agenthub.sqlite");
    archiveDb.onlineBackupTo(snapDbPath);

    const integrity = verifySqliteIntegrity(snapDbPath);
    if (!integrity.ok) {
      await fsp.rm(backupDir, { recursive: true, force: true });
      throw new Error(`备份库完整性校验失败: ${integrity.detail}`);
    }
    const dbHash = await computeFileSha256(snapDbPath);

    const snapReader = new DatabaseSync(snapDbPath, { readOnly: true });
    let rows: BackupManifestEntry[] = [];
    try {
      rows = snapReader
        .prepare(
          `SELECT id AS version_id, artifact_id, project_id, version, storage_rel_path, sha256, size_bytes
           FROM artifact_versions
           ORDER BY created_at ASC, version ASC`,
        )
        .all() as unknown as BackupManifestEntry[];
    } finally {
      snapReader.close();
    }

    const filesRoot = path.join(backupDir, "files");
    await fsp.mkdir(filesRoot, { recursive: true, mode: 0o700 });

    for (const row of rows) {
      const srcAbs = this.resolveInsideData(row.storage_rel_path);
      const dstAbs = resolveSubpathStrict(filesRoot, row.storage_rel_path);
      await fsp.mkdir(path.dirname(dstAbs), { recursive: true, mode: 0o700 });
      await fsp.copyFile(srcAbs, dstAbs);
      await fsp.chmod(dstAbs, 0o400);
      const verified = await computeFileSha256(dstAbs);
      if (verified.sha256 !== row.sha256 || verified.size !== row.size_bytes) {
        await fsp.rm(backupDir, { recursive: true, force: true });
        throw new Error(
          `备份产物校验失败 (${row.storage_rel_path}): expected=${row.sha256}, actual=${verified.sha256}`,
        );
      }
    }

    const manifest: BackupManifest = {
      format: "agenthub-backup-v1.5",
      created_at: new Date().toISOString(),
      db_file: "agenthub.sqlite",
      db_sha256: dbHash.sha256,
      artifact_version_count: rows.length,
      artifacts: rows,
    };
    const manifestPath = path.join(backupDir, "manifest.json");
    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await fsp.chmod(manifestPath, 0o600);

    if (options?.retain && options.retain > 0) {
      await pruneOldBackups(baseBackupsDir, options.retain);
    }

    return { backupDir, manifest };
  }
}

/**
 * Restore a backup bundle into a clean target data directory and verify SQLite integrity
 * plus EVERY artifact file's SHA-256 against both manifest.json and the restored database.
 */
export async function restoreAndVerifyBackup(
  backupDir: string,
  targetDataDir: string,
): Promise<{
  ok: boolean;
  restored_db_sha256: string;
  verified_artifacts: number;
  manifest_created_at: string;
}> {
  const absBackup = path.resolve(backupDir);
  const absTarget = path.resolve(targetDataDir);

  if (fs.existsSync(absTarget)) {
    const existing = await fsp.readdir(absTarget);
    if (existing.length > 0) {
      throw new Error(`恢复目标目录非空，拒绝覆盖: ${absTarget}`);
    }
  }

  const manifestRaw = await fsp.readFile(path.join(absBackup, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as BackupManifest;
  if (manifest.format !== "agenthub-backup-v1.5") {
    throw new Error(`不支持的备份格式: ${String(manifest.format)}`);
  }

  const srcDb = path.join(absBackup, manifest.db_file);
  const srcDbHash = await computeFileSha256(srcDb);
  if (srcDbHash.sha256 !== manifest.db_sha256) {
    throw new Error(`备份数据库 SHA-256 不一致: expected=${manifest.db_sha256}, actual=${srcDbHash.sha256}`);
  }

  const targetStorage = new ArtifactStorage(absTarget);
  const dstDb = targetStorage.dbFilePath();
  await fsp.copyFile(srcDb, dstDb);
  await fsp.chmod(dstDb, 0o600);

  const integrity = verifySqliteIntegrity(dstDb);
  if (!integrity.ok) {
    throw new Error(`恢复后 SQLite 完整性检查失败: ${integrity.detail}`);
  }

  const reader = new DatabaseSync(dstDb, { readOnly: true });
  let dbRows: BackupManifestEntry[] = [];
  try {
    dbRows = reader
      .prepare(
        `SELECT id AS version_id, artifact_id, project_id, version, storage_rel_path, sha256, size_bytes
         FROM artifact_versions
         ORDER BY created_at ASC, version ASC`,
      )
      .all() as unknown as BackupManifestEntry[];
  } finally {
    reader.close();
  }

  if (dbRows.length !== manifest.artifacts.length) {
    throw new Error(`数据库产物版本数 (${dbRows.length}) 与清单 (${manifest.artifacts.length}) 不一致`);
  }

  const filesRoot = path.join(absBackup, "files");
  for (const row of dbRows) {
    const manifestEntry = manifest.artifacts.find((item) => item.version_id === row.version_id);
    if (!manifestEntry || manifestEntry.sha256 !== row.sha256) {
      throw new Error(`清单与数据库记录不一致: version_id=${row.version_id}`);
    }
    const srcFile = resolveSubpathStrict(filesRoot, row.storage_rel_path);
    const dstFile = targetStorage.resolveInsideData(row.storage_rel_path);
    await fsp.mkdir(path.dirname(dstFile), { recursive: true, mode: 0o700 });
    await fsp.copyFile(srcFile, dstFile, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(dstFile, 0o400);

    const verified = await computeFileSha256(dstFile);
    if (verified.sha256 !== row.sha256 || verified.size !== row.size_bytes) {
      throw new Error(
        `恢复产物 SHA-256 校验失败 (${row.storage_rel_path}): expected=${row.sha256}, actual=${verified.sha256}`,
      );
    }
  }

  return {
    ok: true,
    restored_db_sha256: srcDbHash.sha256,
    verified_artifacts: dbRows.length,
    manifest_created_at: manifest.created_at,
  };
}

export async function computeFileSha256(absPath: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash("sha256");
  let size = 0;
  const stream = fs.createReadStream(absPath);
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    hash.update(buf);
  }
  return { sha256: hash.digest("hex"), size };
}

function resolveSubpathStrict(baseDir: string, relPath: string): string {
  const normalized = path.posix.normalize(relPath.replace(/\\/g, "/"));
  if (!normalized || normalized === "." || normalized.startsWith("..") || normalized.includes("/../")) {
    throw new Error(`非法路径: ${relPath}`);
  }
  const abs = path.resolve(baseDir, ...normalized.split("/"));
  const rel = path.relative(baseDir, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越界: ${relPath}`);
  }
  return abs;
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[\0/\\]/g, "_").trim();
  if (!base || base === "." || base === "..") {
    throw Errors.badRequest("非法的文件名");
  }
  return base.slice(0, 200);
}

async function safeUnlink(absPath: string): Promise<void> {
  try {
    await fsp.unlink(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function pruneOldBackups(baseDir: string, retain: number): Promise<void> {
  const entries = (await fsp.readdir(baseDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("agenthub-backup-"))
    .map((entry) => entry.name)
    .sort();
  while (entries.length > retain) {
    const oldest = entries.shift();
    if (oldest) {
      await fsp.rm(path.join(baseDir, oldest), { recursive: true, force: true });
    }
  }
}
