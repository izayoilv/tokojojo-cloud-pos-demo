#!/bin/sh
set -eu

COMPOSE_FILE="${COMPOSE_FILE:-/opt/tokojojo/compose.yaml}"
ENV_FILE="${ENV_FILE:-/opt/tokojojo/.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/tokojojo}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
POSTGRES_DB="${POSTGRES_DB:-tokojojo}"
POSTGRES_USER="${POSTGRES_USER:-tokojojo}"
PODMAN_COMPOSE="${PODMAN_COMPOSE:-podman-compose}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$BACKUP_DIR/.tokojojo-$stamp.dump.tmp"
final="$BACKUP_DIR/tokojojo-$stamp.dump"
trap 'rm -f "$tmp"' EXIT

"$PODMAN_COMPOSE" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" \
  exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$tmp"

mv "$tmp" "$final"
chmod 600 "$final"
trap - EXIT

find "$BACKUP_DIR" -type f -name 'tokojojo-*.dump' -mtime +"$RETENTION_DAYS" -delete
printf 'backup written: %s\n' "$final"
