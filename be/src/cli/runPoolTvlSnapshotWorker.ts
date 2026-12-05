import { Pool } from 'pg';
import { createChainClientRegistry } from '../chains/clients.js';
import { parseSnapshotConfig, runSnapshotCycle } from '../pools/tvlCapture.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const config = parseSnapshotConfig(process.env);
const pool = new Pool({ connectionString: databaseUrl, max: 2 });
const rpcClients = createChainClientRegistry(process.env);
let stopping = false;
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
} finally { await pool.end(); }
