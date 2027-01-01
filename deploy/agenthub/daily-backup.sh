#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/local/bin:$PATH"

# Online hot backup of AgentHub SQLite (VACUUM INTO) + all immutable artifacts with SHA-256 verification.
# Retains the latest 14 point-in-time snapshots under /data/backups/.
docker exec agenthub node /app/admin-cli.mjs backup --retain 14
