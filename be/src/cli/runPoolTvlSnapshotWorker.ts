import { Pool } from 'pg';
import { ApiEventBus } from '../api/events.js';
import { listenForDatabaseEvents } from '../api/pgEvents.js';
import { createChainClientRegistry } from '../chains/clients.js';
import { capturePoolTvlById, parseSnapshotConfig, runSnapshotCycle } from '../pools/tvlCapture.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const config = parseSnapshotConfig(process.env);
const pool = new Pool({ connectionString: databaseUrl, max: 4, keepAlive: true });
pool.on('error', (error) => { console.error('Pool TVL worker pool error:', error); });
const rpcClients = createChainClientRegistry(process.env);
let stopping = false;

// Live per-pool TVL refresh on swap (`pool.changed`): keeps TVL fresh within ~300ms for active
// pools instead of waiting for the full 7,000+ pool periodic sweep. Per-pool cooldown (5s) also
// ignores our own post-capture `pool.changed` announcement so it can never self-trigger a loop.
const LIVE_POOL_TVL_COOLDOWN_MS = 5_000;
const LIVE_POOL_QUEUE_MAX = 100;
const liveQueue = new Map<string, { chainId: number; poolId: string }>();
const recentRefreshed = new Map<string, number>();
let liveRunning = 0;

function pumpLiveTvl(): void {
  if (stopping || liveRunning >= 2) return;
  const next = liveQueue.entries().next();
  if (next.done) return;
  const [key, item] = next.value;
  liveQueue.delete(key);
  const client = rpcClients.resolve(item.chainId);
  if (!client) { pumpLiveTvl(); return; }
  liveRunning += 1;
  recentRefreshed.set(key, Date.now());
  void capturePoolTvlById(pool, client, item.chainId, item.poolId, Math.floor(Date.now() / 1000))
    .then(async (captured) => {
      if (captured && !stopping) {
        recentRefreshed.set(key, Date.now());
        await pool.query('SELECT pg_notify($1, $2)', ['launchpad_events', JSON.stringify({
          type: 'pool.changed', chainId: item.chainId, poolId: captured.poolId, poolTokens: captured.poolTokens,
        })]).catch(() => {});
      }
    })
    .catch(() => { /* periodic full sweep catches up */ })
    .finally(() => {
      liveRunning -= 1;
      if (recentRefreshed.size > 2_000) {
        const cutoff = Date.now() - LIVE_POOL_TVL_COOLDOWN_MS;
        for (const [k, at] of recentRefreshed) if (at < cutoff) recentRefreshed.delete(k);
      }
      pumpLiveTvl();
    });
}

const bus = new ApiEventBus();
bus.subscribe((event) => {
  if (event.type !== 'pool.changed' || !event.poolId) return;
  const key = `${event.chainId}:${event.poolId.toLowerCase()}`;
  const lastAt = recentRefreshed.get(key) ?? 0;
  if (Date.now() - lastAt < LIVE_POOL_TVL_COOLDOWN_MS) return;
  if (!liveQueue.has(key) && liveQueue.size >= LIVE_POOL_QUEUE_MAX) return;
  liveQueue.set(key, { chainId: event.chainId, poolId: event.poolId.toLowerCase() });
  pumpLiveTvl();
});
const stopListening = await listenForDatabaseEvents(pool, bus).catch((error) => {
  console.error('Pool TVL LISTEN setup failed; using periodic sweep only:', error);
  return async () => {};
});

process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

try {
  while (!stopping) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const { chain } of rpcClients.all()) {
      if (stopping) break;
      const client = rpcClients.resolve(chain.id);
      if (!client) continue;
      try {
        const result = await runSnapshotCycle(pool, client, config, nowSeconds, chain.id);
        console.log(`Pool TVL snapshots [chain=${chain.id}]: captured=${result.captured} skipped=${result.skipped} pruned=${result.pruned}`);
      } catch (error) {
        console.error(`Pool TVL snapshot cycle failed on chain ${chain.id}; retrying next interval:`, error);
      }
    }
    for (let waited = 0; waited < config.intervalSeconds && !stopping; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
} finally {
  await stopListening();
  await pool.end();
}
