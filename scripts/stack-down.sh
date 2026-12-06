#!/usr/bin/env bash
# Stops all processes started by `npm run up` (`scripts/stack-up.sh`).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
pids_file="$root/.runtime/stack/pids"

kill_tree() {
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" 2>/dev/null || true
}

if [ ! -f "$pids_file" ]; then
  echo "No running stack recorded ($pids_file not found)."
  exit 0
fi

while read -r pid name; do
  [ -n "${pid:-}" ] && kill_tree "$pid"
done < "$pids_file"

rm -f "$pids_file"
echo "Stopped Launchpad Aggregator stack."
