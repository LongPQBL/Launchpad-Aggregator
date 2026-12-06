#!/usr/bin/env bash
# Runs once automatically after Envio Cloud history sync catches up near chain head:
# backfills historical Chainlink oracle rounds, launch candles, volume/USD-candle rollups, and 24h volume leaderboard.
set -uo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
state="$root/.runtime/stack"
marker="$state/after-catchup.done"
lag="${AFTER_CATCHUP_LAG:-2000}"

[ -f "$marker" ] && exit 0
cd "$root"

env_val() { grep -E "^$2=" "$1" 2>/dev/null | head -1 | cut -d= -f2- || true; }
db_url="${DATABASE_URL:-$(env_val "$root/be/.env" DATABASE_URL)}"
rpc_url="${RH_HTTP_RPC_URL:-$(env_val "$root/be/.env" RH_HTTP_RPC_URL)}"
rpc_url="${rpc_url:-https://rpc.mainnet.chain.robinhood.com}"

head_block() {
  curl -s -m 10 -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' "$rpc_url" \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{console.log(parseInt(JSON.parse(d).result,16))}catch{}})'
}

min_watermark() {
  node -e '
    const { Pool } = require("./node_modules/pg");
    const pool = new Pool({ connectionString: process.argv[1], connectionTimeoutMillis: 3000 });
    pool.query(`
      SELECT min(processed_watermark) AS wm
      FROM envio_sync_cursors
      WHERE lane = '\''history'\'' AND stream IN ('\''v2-launch'\'','\''v2-curve'\'','\''v3-launch'\'','\''v4-swap'\'')
    `).then(r => { if (r.rows[0]?.wm != null) console.log(r.rows[0].wm); })
      .catch(() => {})
      .finally(() => pool.end());
  ' "$db_url"
}

echo "$(date -u +%FT%TZ) waiting for Envio history sync to reach within ${lag} blocks of head..."
while true; do
  head="$(head_block || true)"
  wm="$(min_watermark || true)"
  if [ -n "$head" ] && [ -n "$wm" ] && [ $((head - wm)) -le "$lag" ]; then
    break
  fi
  sleep 20
done

echo "$(date -u +%FT%TZ) caught up (head=$head, wm=$wm) — running one-time oracle & rollup backfills..."
npm run -w be prices:backfill-history -- --concurrency 8 || true
npm run -w be candles:backfill
npm run -w be charts:backfill-volume -- --concurrency 6
npm run -w be launch-volume:backfill
POOL_PARITY_APPLY=true npm run -w be pools:parity -- --auto || true
date -u +%FT%TZ > "$marker"
echo "$(date -u +%FT%TZ) after-catchup backfill complete."
