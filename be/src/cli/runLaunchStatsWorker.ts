import { Pool } from 'pg';
import { createChainClientRegistry } from '../chains/clients.js';
import { refreshLaunchStatsOnce } from '../api/launchStatsWorker.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const batchLimit = Number(process.env.LAUNCH_STATS_BATCH_LIMIT ?? 500);
const tickMs = Number(process.env.LAUNCH_STATS_TICK_MS ?? 2_000);
const concurrency = Number(process.env.LAUNCH_STATS_CONCURRENCY ?? 12);
const pool = new Pool({ connectionString: databaseUrl, max: concurrency + 1 });
const rpcClients = createChainClientRegistry(process.env);
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

try {
  while (!stopping) {
    for (const { chain } of rpcClients.all()) {
      if (stopping) break;
      try {
        const count = await refreshLaunchStatsOnce(pool, rpcClients.resolve, batchLimit, new Date(), concurrency, chain.id);
        console.log(new Date().toISOString(), `chain=${chain.id}`, 'refreshed launch stats', count);
      } catch (error) {
        console.error(`Launch stats refresh failed on chain ${chain.id}; retrying:`, error);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, tickMs));
  }
} finally {
  await pool.end();
}
