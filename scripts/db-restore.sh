#!/usr/bin/env bash
# Restores a compressed PostgreSQL snapshot (`.dump`) created by `npm run db:snapshot` so a fresh clone
# starts fully synced in seconds instead of waiting for multi-million-block backfill.
# Usage: npm run db:restore -- <path-or-https-url.dump>
set -euo pipefail

src="${1:-}"
[ -n "$src" ] || { echo "Usage: npm run db:restore -- <path-or-url.dump>" >&2; exit 2; }

root="$(cd "$(dirname "$0")/.." && pwd)"
env_val() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- || true; }
[ -f "$root/be/.env" ] || cp "$root/be/.env.example" "$root/be/.env"
db_url="${DATABASE_URL:-$(env_val "$root/be/.env" DATABASE_URL)}"
[ -n "$db_url" ] || { echo "DATABASE_URL is required" >&2; exit 1; }

tmp_file=""
cleanup() { [ -n "$tmp_file" ] && rm -f "$tmp_file"; }
trap cleanup EXIT

if [[ "$src" =~ ^https?:// ]]; then
  tmp_file="$(mktemp /tmp/launchpad-snapshot.XXXXXX.dump)"
  echo "Downloading snapshot from $src..."
  curl -fL --progress-bar "$src" -o "$tmp_file"
  dump_file="$tmp_file"
else
  [ -f "$src" ] || { echo "Snapshot file not found: $src" >&2; exit 1; }
  dump_file="$src"
fi

db_port="$(node -e 'console.log(new URL(process.argv[1]).port || "5432")' "$db_url")"
if [ "$db_port" = "55432" ] && command -v docker >/dev/null 2>&1; then
  (cd "$root" && docker compose up -d postgres)
fi

if command -v pg_restore >/dev/null 2>&1; then
  pg_restore --clean --if-exists --no-owner --no-acl -j 4 -d "$db_url" "$dump_file"
else
  container="$(docker ps --filter publish=55432 --format '{{.Names}}' | head -1)"
  [ -n "$container" ] || { echo "Install pg_restore or start Docker Postgres first" >&2; exit 1; }
  db_name="$(node -e 'console.log(new URL(process.argv[1]).pathname.replace(/^\//,""))' "$db_url")"
  docker exec -i "$container" pg_restore -U launchpad --clean --if-exists --no-owner --no-acl -d "$db_name" < "$dump_file"
fi

mkdir -p "$root/.runtime/stack"
date -u +%FT%TZ > "$root/.runtime/stack/after-catchup.done"
echo "Snapshot restored. Run 'npm run up' to catch up the latest live blocks."
