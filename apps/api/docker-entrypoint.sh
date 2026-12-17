#!/bin/sh
set -eu

SECRETS_DIR="${SECRETS_DIR:-/run/secrets}"

read_secret() {
  name="$1"
  target="$2"
  file="$SECRETS_DIR/$name"
  if [ ! -r "$file" ]; then
    printf 'entrypoint: secret file not readable: %s\n' "$file" >&2
    exit 1
  fi
  value="$(cat "$file")"
  if [ -z "$value" ]; then
    printf 'entrypoint: secret file is empty: %s\n' "$file" >&2
    exit 1
  fi
  export "$target=$value"
}

read_secret password_pepper PASSWORD_PEPPER
read_secret paseto_active_private_key PASETO_ACTIVE_PRIVATE_KEY
read_secret postgres_password POSTGRES_PASSWORD

POSTGRES_USER="${POSTGRES_USER:-tokojojo}"
POSTGRES_DB="${POSTGRES_DB:-tokojojo}"
POSTGRES_HOST="${POSTGRES_HOST:-postgres}"
export POSTGRES_USER POSTGRES_DB POSTGRES_HOST

if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:5432/${POSTGRES_DB}"
  export DATABASE_URL
fi
unset POSTGRES_PASSWORD

exec "$@"
