#!/usr/bin/env bash
# Read-only status of the Launchpad Aggregator stack. Never prints secrets or private RPC keys.
set -uo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
state="$root/.runtime/stack"
pids_file="$state/pids"
env_val() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- || true; }

db_url="${DATABASE_URL:-$(env_val "$root/be/.env" DATABASE_URL)}"
envio_url="${ENVIO_GRAPHQL_URL:-$(env_val "$root/be/.env" ENVIO_GRAPHQL_URL)}"
api_port="${API_PORT:-$(env_val "$root/be/.env" API_PORT)}"
api_port="${api_port:-3001}"

echo "=== Processes ==="
if [ -f "$pids_file" ]; then
  while read -r pid name; do
    [ -n "${pid:-}" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      printf "  [UP]   %-16s pid=%s\n" "$name" "$pid"
    elif [ "$name" = "after-catchup" ] && [ -f "$state/after-catchup.done" ]; then
      printf "  [DONE] %-16s completed=%s\n" "$name" "$(cat "$state/after-catchup.done")"
    else
      printf "  [DOWN] %-16s pid=%s\n" "$name" "$pid"
    fi
  done < "$pids_file"
else
  echo "  (no $pids_file — stack not started via 'npm run up')"
fi

echo ""
echo "=== Envio Cloud ==="
if [ -n "$envio_url" ]; then
  curl -s -m 10 -H 'content-type: application/json' \
    --data '{"query":"{ _meta { chainId isReady progressBlock sourceBlock } }"}' \
    "$envio_url" | node -e '
      let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>{
        try {
          const m = JSON.parse(d)?.data?._meta?.[0];
          if (!m) { console.log("  unavailable"); return; }
          console.log(`  chain=${m.chainId} ready=${m.isReady} progress=${m.progressBlock} head=${m.sourceBlock}`);
        } catch { console.log("  parse error"); }
      });
    '
fi

echo ""
echo "=== Database ==="
if [ -n "$db_url" ]; then
  node -e '
    const { Pool } = require("./node_modules/pg");
    const pool = new Pool({ connectionString: process.argv[1], connectionTimeoutMillis: 3000 });
    pool.query(`
      SELECT
        (SELECT count(*) FROM launches) AS launches,
        (SELECT count(*) FROM launches WHERE protocol_version = '\''v3'\'') AS v3_launches,
        (SELECT count(*) FROM pool_catalog WHERE verified = true) AS pools,
        (SELECT count(*) FROM candles) AS launch_candles,
        (SELECT count(*) FROM pool_candles) AS pool_candles,
        (SELECT count(*) FROM unresolved_events) AS unresolved,
        (SELECT count(*) FROM candle_dirty_buckets) AS dirty_launch,
        (SELECT count(*) FROM pool_candle_dirty_buckets) AS dirty_pool,
        (SELECT min(processed_watermark) FROM envio_sync_cursors WHERE lane = '\''history'\'') AS min_wm,
        (SELECT max(processed_watermark) FROM envio_sync_cursors WHERE lane = '\''tail'\'') AS max_tail
    `).then(r => {
      const row = r.rows[0];
      console.log(`  launches=${row.launches} (v3=${row.v3_launches}) pools=${row.pools} candles=${row.launch_candles}/${row.pool_candles}`);
      console.log(`  unresolved=${row.unresolved} dirty=${row.dirty_launch}/${row.dirty_pool} history_min_wm=${row.min_wm ?? "none"} tail_max_wm=${row.max_tail ?? "none"}`);
    }).catch(err => console.log("  error:", err.message)).finally(() => pool.end());
  ' "$db_url"
fi

echo ""
echo "=== API Latency ==="
probe() {
  local out
  out="$(curl -s -o /dev/null -m 15 -w 'HTTP %{http_code}  %{time_total}s' "http://127.0.0.1:${api_port}$2")"
  printf "  %-16s %s\n" "$1" "$out"
}
probe "launches"     "/v1/launches?chainId=4663&limit=20"
probe "pools"        "/v1/pools?chainId=4663&limit=20"
probe "transactions" "/v1/transactions?limit=20"
probe "coverage"     "/v1/coverage"
