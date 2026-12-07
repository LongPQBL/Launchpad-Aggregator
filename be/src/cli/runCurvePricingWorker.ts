import { Pool } from 'pg';
import { ApiEventBus } from '../api/events.js';
import { listenForDatabaseEvents } from '../api/pgEvents.js';
import { createRobinhoodPublicClient } from '../chains/robinhood.js';
import { EnvioGraphqlClient, type EnvioReadSource } from '../envioSync/envioGraphql.js';
import { applyCurvePricingOnce } from '../market/curvePricing.js';

const databaseUrl = process.env.DATABASE_URL;
const envioGraphqlUrl = process.env.ENVIO_GRAPHQL_URL;
const envioDatabaseUrl = process.env.ENVIO_DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
if (!envioGraphqlUrl && !envioDatabaseUrl) throw new Error('ENVIO_GRAPHQL_URL or ENVIO_DATABASE_URL is required');
const batchLimit = Number(process.env.CURVE_PRICING_BATCH_LIMIT ?? 100);
const concurrency = Number(process.env.CURVE_PRICING_CONCURRENCY ?? 8);
const tickMs = Number(process.env.CURVE_PRICING_TICK_MS ?? 3_000);
const pool = new Pool({ connectionString: databaseUrl, keepAlive: true });
pool.on('error', (error) => { console.error('Curve pricing worker pool error:', error); });
const envioPool: EnvioReadSource = envioGraphqlUrl
  ? new EnvioGraphqlClient({
    endpoint: envioGraphqlUrl,
    token: process.env.ENVIO_GRAPHQL_TOKEN || undefined,
    minRequestIntervalMs: Number(process.env.CURVE_PRICING_ENVIO_MIN_INTERVAL_MS ?? process.env.ENVIO_GRAPHQL_MIN_INTERVAL_MS ?? 2000),
  })
  : new Pool({ connectionString: envioDatabaseUrl });
const client = createRobinhoodPublicClient(process.env.RH_HTTP_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
let stopping = false;
let wakePending = false;
let wakeSleep: (() => void) | null = null;
const wake = () => {
  if (wakeSleep) { const fn = wakeSleep; wakeSleep = null; fn(); }
  else wakePending = true;
};
const sleepUntilWake = (ms: number) => new Promise<void>((resolve) => {
  if (stopping || wakePending) { wakePending = false; resolve(); return; }
  const timer = setTimeout(() => { wakeSleep = null; resolve(); }, ms);
  wakeSleep = () => { clearTimeout(timer); resolve(); };
});
const bus = new ApiEventBus();
bus.subscribe((event) => { if (event.type === 'trade.created') wake(); });
const stopListening = await listenForDatabaseEvents(pool, bus).catch((error) => {
  console.error('Curve pricing LISTEN setup failed; using timer polling:', error);
  return async () => {};
});
process.on('SIGINT', () => { stopping = true; wake(); });
process.on('SIGTERM', () => { stopping = true; wake(); });

try {
  while (!stopping) {
    try {
      const report = await applyCurvePricingOnce(pool, envioPool, client, batchLimit, new Date(), undefined, concurrency);
      if (report.processed > 0 || report.failed > 0) {
        console.log(new Date().toISOString(), 'priced curve trades', report);
      }
      if (report.processed >= batchLimit) continue;
    } catch (error) {
      console.error('Curve pricing pass failed; retrying:', error);
    }
    await sleepUntilWake(tickMs);
  }
} finally {
  await stopListening();
  await pool.end();
  await envioPool.end();
}
