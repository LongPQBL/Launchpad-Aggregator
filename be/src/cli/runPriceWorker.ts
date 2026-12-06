import { Pool } from 'pg';
import { createRobinhoodPublicClient, robinhood } from '../chains/robinhood.js';
import { enrichPricesOnce, maintainRollingWindows, syncLiveAggregatorHeads } from '../market/quotePricing/priceEnrichment.js';
import { quoteFeedRegistry } from '../market/quoteFeedRegistry.js';
import { createBlockLocator } from '../chains/blockLocator.js';
import { syncStockReferenceFeeds } from '../market/quotePricing/stockReference.js';
import { syncDerivedReferenceFeeds } from '../market/quotePricing/derivedReference.js';
import { assetDecimals } from '../pools/stats.js';

// Keeps the USD quote feeds resolved and their oracle rounds up to date: resolves pending feed-resolution jobs, backfills the rounds of the
// rolling window and of any enqueued range (see `npm run -w be prices:backfill-history`). It also prices the tokenized stocks that have no on-chain
// feed from the stock's own price (stock-reference, see market/quotePricing/stockReference.ts). One pass every PRICE_WORKER_INTERVAL_SECONDS (default 30).
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const intervalSeconds = Number(process.env.PRICE_WORKER_INTERVAL_SECONDS ?? 30);
if (!Number.isFinite(intervalSeconds) || intervalSeconds < 5) throw new Error('PRICE_WORKER_INTERVAL_SECONDS must be a number of at least 5');
const stockIntervalSeconds = Number(process.env.STOCK_REF_INTERVAL_SECONDS ?? 120);
if (!Number.isFinite(stockIntervalSeconds) || stockIntervalSeconds < 10) throw new Error('STOCK_REF_INTERVAL_SECONDS must be a number of at least 10');
const derivedIntervalSeconds = Number(process.env.DERIVED_REF_INTERVAL_SECONDS ?? 60);
if (!Number.isFinite(derivedIntervalSeconds) || derivedIntervalSeconds < 10) throw new Error('DERIVED_REF_INTERVAL_SECONDS must be a number of at least 10');
const stockIntervalMs = stockIntervalSeconds * 1000;
const derivedIntervalMs = derivedIntervalSeconds * 1000;
const pool = new Pool({ connectionString: databaseUrl, max: 2, keepAlive: true });
pool.on('error', (error) => {
  console.error('Price worker DB idle pool error (will reconnect):', error instanceof Error ? error.message : String(error));
});
const client = createRobinhoodPublicClient(process.env.RH_HTTP_RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com');
const locate = createBlockLocator(client);
const stockDeps = {
  fetchJson: async (url: string) => {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Stock price request failed: ${response.status}`);
    return response.json() as Promise<unknown>;
  },
  symbolOf: quoteFeedRegistry.resolveSymbol,
  locate,
};
let stopping = false;
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

let lastStockSyncAt = 0;
let lastDerivedSyncAt = 0;

try {
  while (!stopping) {
    // 1. Live Chainlink head sync ALWAYS runs first (1 Multicall3 batch; 0 extra RPC calls when idle)
    // so ETH/USD & stablecoin rounds stay <15s fresh even during heavy stock/derived sweeps or backfills.
    const live = await syncLiveAggregatorHeads(pool, client, robinhood.id).catch((error) => {
      console.error('live aggregator head sync failed:', error);
      return null;
    });
    if (live && live.inserted > 0) console.log(new Date().toISOString(), 'live aggregator rounds', live);

    await maintainRollingWindows(pool, robinhood.id, new Date()).catch((error) => console.error('rolling windows failed:', error));
    const report = await enrichPricesOnce(pool, client, robinhood.id, new Date(), quoteFeedRegistry.resolve).catch((error) => {
      console.error('price enrichment failed:', error);
      return null;
    });
    console.log(new Date().toISOString(), report);

    const nowMs = Date.now();
    if (nowMs - lastDerivedSyncAt >= derivedIntervalMs) {
      lastDerivedSyncAt = nowMs;
      const derived = await syncDerivedReferenceFeeds(pool, robinhood.id, { decimalsOf: (address) => assetDecimals(client, address) }, new Date()).catch((error) => {
        console.error('derived reference prices failed:', error);
        return null;
      });
      if (derived && (derived.registered > 0 || derived.inserted > 0)) console.log(new Date().toISOString(), 'derived reference', derived);
    }
    if (nowMs - lastStockSyncAt >= stockIntervalMs) {
      lastStockSyncAt = nowMs;
      const stocks = await syncStockReferenceFeeds(pool, robinhood.id, stockDeps, new Date()).catch((error) => {
        console.error('stock reference prices failed:', error);
        return null;
      });
      if (stocks && (stocks.registered > 0 || stocks.inserted > 0)) console.log(new Date().toISOString(), 'stock reference', stocks);
    }
    for (let waited = 0; waited < intervalSeconds && !stopping; waited += 1) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} finally { await pool.end(); }
