import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export class ArchiveDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL UNIQUE,
        tool_name TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('agent', 'admin')),
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        last_used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        git_remote TEXT UNIQUE,
        docs_ref TEXT,
        excluded INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        logical_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'general',
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_ref TEXT,
        latest_version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, logical_name)
      );

      CREATE TABLE IF NOT EXISTS artifact_versions (
        id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL REFERENCES artifacts(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        version INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        storage_rel_path TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_ref TEXT,
        source_agent TEXT NOT NULL,
        source_device TEXT NOT NULL,
        actor_key_id TEXT REFERENCES api_keys(id),
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(artifact_id, version)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_versions_idempotency
        ON artifact_versions(actor_key_id, project_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_artifact_versions_artifact_sha
        ON artifact_versions(artifact_id, sha256);

      CREATE INDEX IF NOT EXISTS idx_artifacts_project_updated
        ON artifacts(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        actor_key_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id),
        logical_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'general',
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_ref TEXT,
        media_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        idempotency_key TEXT,
        expected_sha256 TEXT,
        staged_rel_path TEXT NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        computed_sha256 TEXT,
        status TEXT NOT NULL CHECK (status IN ('initiated', 'uploaded', 'committed', 'expired')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS code_states (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        repo_remote TEXT,
        branch TEXT,
        head_sha TEXT,
        recoverable_status TEXT NOT NULL CHECK (recoverable_status IN ('confirmed', 'unconfirmed')),
        recoverable_sha TEXT,
        uncommitted TEXT NOT NULL CHECK (uncommitted IN ('yes', 'no', 'unknown')),
        unpushed TEXT NOT NULL CHECK (unpushed IN ('yes', 'no', 'unknown')),
        device_name TEXT NOT NULL,
        source_agent TEXT NOT NULL,
        actor_key_id TEXT REFERENCES api_keys(id),
        observed_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_code_states_project_observed
        ON code_states(project_id, observed_at DESC);

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_id TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        project_id TEXT,
        outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error')),
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_events_created
        ON audit_events(created_at DESC);

      CREATE TABLE IF NOT EXISTS server_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if already rolled back
      }
      throw error;
    }
  }

  /**
   * Online hot backup via SQLite `VACUUM INTO` (safe while WAL writers/readers are active).
   */
  onlineBackupTo(destPath: string): void {
    if (!destPath || /[\0\r\n]/.test(destPath)) {
      throw new Error("Invalid backup destination path");
    }
    if (fs.existsSync(destPath)) {
      throw new Error(`Backup destination already exists: ${destPath}`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const escaped = destPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    fs.chmodSync(destPath, 0o600);
  }

  healthCheck(): boolean {
    const row = this.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  close(): void {
    this.db.close();
  }
}

export function verifySqliteIntegrity(dbPath: string): { ok: boolean; detail: string } {
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = reader.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
    const detail = String(row?.integrity_check ?? "unknown");
    return { ok: detail === "ok", detail };
  } finally {
    reader.close();
  }
}
