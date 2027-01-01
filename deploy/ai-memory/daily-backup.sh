#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${AI_MEMORY_BACKUP_DIR:-$SCRIPT_DIR/backups}"
RETAIN="${AI_MEMORY_BACKUP_RETAIN:-14}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_FILE="ai-memory-${STAMP}.tar.gz"

docker exec ai-memory ai-memory backup --output "/data/backups/${OUT_FILE}"
if [ -f "$SCRIPT_DIR/data/backups/${OUT_FILE}" ]; then
  mv "$SCRIPT_DIR/data/backups/${OUT_FILE}" "$BACKUP_DIR/${OUT_FILE}"
  chmod 600 "$BACKUP_DIR/${OUT_FILE}"
fi

# Retain latest N archives
ls -1t "$BACKUP_DIR"/ai-memory-*.tar.gz 2>/dev/null | tail -n +"$((RETAIN + 1))" | xargs -r rm -f
