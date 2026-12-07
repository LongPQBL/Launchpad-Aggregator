#!/usr/bin/env bash
# Starts the full Launchpad Aggregator stack using Envio Cloud GraphQL (no self-hosted Docker Envio needed):
#   PostgreSQL (Docker or existing local DB) -> migrations & oracle seed -> Envio Cloud sync ->
#   BE API (:3001) -> 7 BE workers -> post-catchup rollup backfill -> Next.js production server (:3000).
#
# Usage:
#   npm run up
#   WITH_FE=0 npm run up              # backend only
#   BUILD_FE=1 npm run up             # force fresh `next build` before starting FE
#   START_BLOCK=131500000 npm run up  # override ENVIO_HISTORY_START_BLOCK for a quick short window
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
state="$root/.runtime/stack"
logs="$state/logs"
pids_file="$state/pids"

die() { echo "stack-up: $*" >&2; exit 1; }
env_val() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- || true; }
port_busy() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -tln "sport = :$1" 2>/dev/null | grep -q ":$1"
  else
    return 1
  fi
}

# ---- 1. Preflight & auto-bootstrap env files ------------------------------------------------------------
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$node_major" -ge 24 ] || die "Node.js >= 24 is required (found $(node -v 2>/dev/null || echo none)); run 'nvm use'"

if [ -f "$pids_file" ]; then
  while read -r pid _; do
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
      die "stack is already running (pid $pid). Stop it first with 'npm run down'."
    fi
  done < "$pids_file"
  rm -f "$pids_file"
fi

if [ ! -f "$root/be/.env" ]; then
  cp "$root/be/.env.example" "$root/be/.env"
  echo "Created be/.env from be/.env.example"
fi
if [ ! -f "$root/fe/.env.local" ]; then
  cp "$root/fe/.env.example" "$root/fe/.env.local"
  echo "Created fe/.env.local from fe/.env.example"
fi

# Auto-replace the example VOLUME_CURSOR_SECRET placeholder with a strong random secret.
current_secret="$(env_val "$root/be/.env" VOLUME_CURSOR_SECRET)"
if [ -z "$current_secret" ] || [ "$current_secret" = "dev-local-only-not-a-real-secret-replace-me" ]; then
  fresh_secret="$(openssl rand -hex 32)"
  if grep -qE '^VOLUME_CURSOR_SECRET=' "$root/be/.env"; then
    tmp_env="$(mktemp)"
    sed "s|^VOLUME_CURSOR_SECRET=.*|VOLUME_CURSOR_SECRET=${fresh_secret}|" "$root/be/.env" > "$tmp_env"
    mv "$tmp_env" "$root/be/.env"
  else
    printf '\nVOLUME_CURSOR_SECRET=%s\n' "$fresh_secret" >> "$root/be/.env"
  fi
  echo "Generated random VOLUME_CURSOR_SECRET in be/.env"
fi

db_url="${DATABASE_URL:-$(env_val "$root/be/.env" DATABASE_URL)}"
envio_url="${ENVIO_GRAPHQL_URL:-$(env_val "$root/be/.env" ENVIO_GRAPHQL_URL)}"
api_port="${API_PORT:-$(env_val "$root/be/.env" API_PORT)}"
api_port="${api_port:-3001}"
fe_port="${FE_PORT:-3000}"
with_fe="${WITH_FE:-1}"

[ -n "$db_url" ] || die "DATABASE_URL is empty in be/.env"
[ -n "$envio_url" ] || die "ENVIO_GRAPHQL_URL is empty in be/.env"

port_busy "$api_port" && die "API port $api_port is already in use"
[ "$with_fe" = "1" ] && port_busy "$fe_port" && die "FE port $fe_port is already in use"

# ---- 2. Ensure PostgreSQL is reachable (auto-starts Docker Compose Postgres for default port 55432) -----
db_host="$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$db_url")"
db_port="$(node -e 'console.log(new URL(process.argv[1]).port || "5432")' "$db_url")"
db_ready() {
  node -e 'const net=require("node:net");const s=net.connect(Number(process.argv[2]),process.argv[1]);s.on("connect",()=>{s.destroy();process.exit(0)});s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),1500);' "$db_host" "$db_port"
}

if ! db_ready; then
  if [ "$db_port" = "55432" ] && command -v docker >/dev/null 2>&1; then
    echo "Starting PostgreSQL via docker compose..."
    (cd "$root" && docker compose up -d postgres)
    for _ in $(seq 1 30); do
      db_ready && break
      sleep 1
    done
  fi
  db_ready || die "PostgreSQL is not reachable at ${db_host}:${db_port}. Start Postgres or run 'docker compose up -d postgres'."
fi

# ---- 3. Migrations & known Chainlink feeds seed ---------------------------------------------------------
mkdir -p "$logs"
cd "$root"

export DATABASE_URL="$db_url"
export ENVIO_GRAPHQL_URL="$envio_url"
export API_PORT="$api_port"
export FE_ORIGIN="${FE_ORIGIN:-http://localhost:${fe_port}}"
[ -n "${START_BLOCK:-}" ] && export ENVIO_HISTORY_START_BLOCK="$START_BLOCK"

echo "Running database migrations and oracle feed seed..."
npm run db:migrate -w be >"$logs/migrate.log" 2>&1 || die "db:migrate failed (see $logs/migrate.log)"
npm run seed:known-quote-feeds -w be >"$logs/seed.log" 2>&1 || die "seed:known-quote-feeds failed (see $logs/seed.log)"

if [ "$with_fe" = "1" ]; then
  if [ "${BUILD_FE:-0}" = "1" ] || [ ! -f "$root/fe/.next/BUILD_ID" ]; then
    echo "Building Next.js production bundle..."
    NEXT_PUBLIC_BE_API_URL="http://127.0.0.1:${api_port}" BE_API_URL="http://127.0.0.1:${api_port}" \
      npm run build -w fe >"$logs/fe-build.log" 2>&1 || die "FE build failed (see $logs/fe-build.log)"
  fi
fi

# ---- 4. Launch services ---------------------------------------------------------------------------------
: > "$pids_file"
start() {
  local name="$1"; shift
  nohup "$@" >"$logs/$name.log" 2>&1 </dev/null &
  echo "$! $name" >> "$pids_file"
}

start sync-envio     npm run sync:envio -w be
sleep 2
start api            npm run dev:api -w be
start candles        npm run candles:worker -w be
start pool-candles   npm run pools:candles:worker -w be
start launch-volume  npm run launch-volume:worker -w be
start launch-stats   npm run launch-stats:worker -w be
start curve-pricing  npm run curve-pricing:worker -w be
start prices         npm run prices:worker -w be
start pool-tvl       npm run pools:tvl-snapshots:worker -w be
start after-catchup  bash "$root/scripts/stack-after-catchup.sh"

fast_lane_mode="${FAST_LANE_MODE:-$(env_val "$root/be/.env" FAST_LANE_MODE)}"
ws_rpc_url="${RH_WS_RPC_URL:-$(env_val "$root/be/.env" RH_WS_RPC_URL)}"
if [ -n "$ws_rpc_url" ] && { [ "$fast_lane_mode" = "on" ] || [ "$fast_lane_mode" = "auto" ] || [ "$fast_lane_mode" = "after-catchup" ]; }; then
  start fast-lane    npm run fast-lane:run -w be
fi

if [ "$with_fe" = "1" ]; then
  start fe env NEXT_PUBLIC_BE_API_URL="http://127.0.0.1:${api_port}" BE_API_URL="http://127.0.0.1:${api_port}" PORT="$fe_port" \
    npm run start -w fe -- -p "$fe_port"
fi

# Wait briefly for API & FE to bind
for _ in $(seq 1 20); do
  curl -sf "http://127.0.0.1:${api_port}/v1/coverage" >/dev/null 2>&1 && break
  sleep 1
done

cat <<EOF

Launchpad Aggregator stack is running:
  API:    http://127.0.0.1:${api_port}
  App:    $([ "$with_fe" = "1" ] && echo "http://localhost:${fe_port}" || echo "disabled (WITH_FE=0)")
  Envio:  ${envio_url}
  Logs:   .runtime/stack/logs/
  Status: npm run status
  Stop:   npm run down
EOF
