#!/usr/bin/env bash
# Exports a compressed PostgreSQL custom-format snapshot (`pg_dump -Fc`) of the synced app database.
# Usage: npm run db:snapshot -- [output_path]
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
env_val() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- || true; }
db_url="${DATABASE_URL:-$(env_val "$root/be/.env" DATABASE_URL)}"
[ -n "$db_url" ] || { echo "DATABASE_URL is required (set in env or be/.env)" >&2; exit 1; }

out="${1:-$root/launchpad-snapshot-$(date +%Y%m%d).dump}"
if command -v pg_dump >/dev/null 2>&1; then
  pg_dump -Fc --no-owner --no-acl -f "$out" "$db_url"
else
  container="$(docker ps --filter publish=55432 --format '{{.Names}}' | head -1)"
  [ -n "$container" ] || { echo "Install pg_dump or start Docker Postgres first" >&2; exit 1; }
  db_name="$(node -e 'console.log(new URL(process.argv[1]).pathname.replace(/^\//,""))' "$db_url")"
  docker exec "$container" pg_dump -U launchpad -Fc --no-owner --no-acl "$db_name" > "$out"
fi

echo "Snapshot written to $out ($(du -h "$out" | awk '{print $1}'))"
