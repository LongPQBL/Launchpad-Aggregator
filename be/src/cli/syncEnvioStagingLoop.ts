import { Pool } from 'pg';
import { createDatabase } from '../db/client.js';
import { createChainPublicClient } from '../chains/clients.js';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import { resolveSyncTablesFromEnv, runAllSyncsOnce, runIncrementalCycle, runRepairCycle,
  runPoolCatalogCycle, runPoolCatalogRepairCycle, runAdditionalPoolCatalogCycle,
  runAdditionalPoolCatalogRepairCycle, additionalPoolRawTablesReady } from '../envioSync/syncAll.js';
import { ensureRegisteredSources } from '../envioSync/ensureSources.js';
import { ensureEnvioReadIndexes, envioTablesPresent } from '../envioSync/ensureEnvioIndexes.js';
import { indexedFromBlockFromEnv, readEnvioProgress } from '../envioSync/envioDb.js';
import { enrichMetadataSafely, resolveMetadataBatchLimit, startMetadataEnrichmentLoop } from '../launchpads/pons/metadataEnrichment.js';
import { enrichPricesOnce, maintainRollingWindows, startPriceEnrichmentLoop } from '../market/quotePricing/priceEnrichment.js';
import { getQuoteFeedRegistryForChain } from '../market/quoteFeedRegistry.js';

function positiveIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${name} must be an integer >= ${min} (got "${raw}")`);
  }
  return parsed;
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const envioDatabaseUrl = process.env.ENVIO_DATABASE_URL;
if (!envioDatabaseUrl) throw new Error('ENVIO_DATABASE_URL is required (points at the Envio Postgres database)');
const chainId = positiveIntEnv('ENVIO_CHAIN_ID', DEFAULT_CHAIN_ID, 1);
const chainConfig = getChainConfig(chainId);
if (!chainConfig) throw new Error(`Unsupported ENVIO_CHAIN_ID=${chainId}; register it in be/src/chains/registry.ts first`);
const intervalMs = positiveIntEnv('ENVIO_SYNC_LOOP_INTERVAL_MS', 900_000, 100);
const syncTarget = (process.env.ENVIO_SYNC_TARGET ?? 'staging') as 'staging' | 'real';
const additionalPoolSourcesAllowed = process.env.ENABLE_ADDITIONAL_POOL_SOURCES !== 'false';
if (syncTarget !== 'staging' && syncTarget !== 'real') throw new Error('ENVIO_SYNC_TARGET must be "staging" or "real"');

const { db, pool } = createDatabase(databaseUrl);
// WAN-hardened pool for Envio Cloud / remote Postgres: TCP keep-alive prevents silent NAT socket drops,
// bounded statement timeout prevents hung pages from wedging the realtime loop, and configurable max supports parallel pool syncs.
const envioPool = new Pool({
  connectionString: envioDatabaseUrl,
  max: positiveIntEnv('ENVIO_POOL_MAX', 8, 4),
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  connectionTimeoutMillis: 15_000,
  statement_timeout: positiveIntEnv('ENVIO_STATEMENT_TIMEOUT_MS', 60_000, 1_000),
});
envioPool.on('error', (error) => {
  console.error('Envio DB idle pool error (will reconnect):', error instanceof Error ? error.message : String(error));
});
const tables = resolveSyncTablesFromEnv();
const metadataClient = syncTarget === 'real' ? createChainPublicClient(chainConfig, process.env) : null;
const quoteFeedRegistry = getQuoteFeedRegistryForChain(chainId);
const metadataBatchLimit = metadataClient ? resolveMetadataBatchLimit(process.env.ENVIO_METADATA_BATCH_LIMIT) : 10;

let stopping = false;
const metadataLoop = metadataClient
  ? startMetadataEnrichmentLoop(() => enrichMetadataSafely(db, envioPool, metadataClient as never, new Date(), (event) => {
    if (event.kind === 'enrichment_error' || (event.claimed ?? 0) > 0) console.log('Envio metadata enrichment:', event);
  }, metadataBatchLimit)) : null;
const priceLoop = metadataClient
  ? startPriceEnrichmentLoop(() => maintainRollingWindows(pool, chainId, new Date())
    .catch((error) => console.error('Rolling-window maintenance failed, will retry next tick:', error))
    .then(() => enrichPricesOnce(pool, metadataClient as never, chainId, new Date(), quoteFeedRegistry.resolve))
    .then((report) => { if (report.claimed > 0) console.log('Price enrichment:', report); })
    .catch((error) => console.error('Price enrichment cycle failed, will retry next tick:', error))) : null;
let metadataStop: Promise<void> | null = null;
let priceStop: Promise<void> | null = null;
const stop = () => {
  stopping = true;
  metadataStop ??= metadataLoop?.stop() ?? Promise.resolve();
  priceStop ??= priceLoop?.stop() ?? Promise.resolve();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// Checked in 1s steps rather than one setTimeout(intervalMs) so SIGINT/SIGTERM during the wait is
// honored within ~1s instead of up to the full interval.
async function interruptibleSleep(ms: number): Promise<void> {
  let waited = 0;
  while (waited < ms && !stopping) {
    const step = Math.min(1000, ms - waited);
    await new Promise((resolve) => setTimeout(resolve, step));
    waited += step;
  }
}

// A jittered backoff after a failed cycle, instead of always retrying at the fixed tail interval —
// a stuck DB or Envio outage must not turn into a tight failing retry loop.
function backoffWithJitter(attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
  return base + Math.floor(Math.random() * base * 0.5);
}

if (syncTarget === 'staging') {
  console.log(`Starting Envio sync loop (target: staging, interval ${intervalMs}ms). Ctrl+C or SIGTERM stops it after the current cycle.`);
  while (!stopping) {
    const startedAt = new Date().toISOString();
    try {
      const { v1Result, v2Result, v4Result } = await runAllSyncsOnce(envioPool, db, tables, syncTarget,
        { updateCoverage: process.env.STAGING_UPDATE_COVERAGE === '1', chainId });
      console.log(`[${startedAt}] Synced V1-legacy from Envio into staging:`, v1Result);
      console.log(`[${startedAt}] Synced V2 from Envio into staging:`, v2Result);
      console.log(`[${startedAt}] Synced V4 from Envio into staging:`, v4Result);
    } catch (error) {
      // A single bad cycle (e.g. a transient DB disconnect, or Envio not having reached a block yet)
      // must not kill the loop — log it and retry at the next interval, matching the main indexer's
      // own per-cycle try/catch resilience (be/src/cli/runFactoryIndexer.ts).
      console.error(`[${startedAt}] Envio staging sync cycle failed, will retry next interval:`, error);
    }
    if (stopping) break;
    await interruptibleSleep(intervalMs);
  }
} else {
  // The 'real' target replaces the old full-table reread loop with bounded incremental tail+history
  // passes on a short interruptible cadence (spec target: 1s). `runAllSyncsOnce` above remains the
  // offline full-table reconciliation command — it is not called from this live loop for 'real'.
  // No RPC client is needed for ingestion itself (metadataClient still drives the separate extended/
  // core-metadata enrichment loops started above).
  await ensureRegisteredSources(db, chainId, indexedFromBlockFromEnv());
  // A fresh window starts the sync next to Envio's container, before Envio has created its tables: wait for them instead of failing every cycle.
  if (!(await envioTablesPresent(envioPool).catch(() => false))) {
    console.log('Waiting for Envio to create its tables...');
    while (!stopping && !(await envioTablesPresent(envioPool).catch(() => false))) await interruptibleSleep(5_000);
  }
  const tailIntervalMs = positiveIntEnv('ENVIO_TAIL_PASS_INTERVAL_MS', 250, 50);
  const limit = positiveIntEnv('ENVIO_INCREMENTAL_PAGE_LIMIT', 5000, 1);
  // Reorg repair compares a whole ~500-block window per stream — materially heavier than one bounded
  // tail page, so it runs far less often than every tick, not on every pass.
  const repairEveryTicks = positiveIntEnv('ENVIO_REPAIR_EVERY_TICKS', 30, 1);
  const indexCheckIntervalMs = 5 * 60_000;
  console.log(`Starting Envio incremental sync loop (chain: ${chainId}, target: real, tail interval ${tailIntervalMs}ms, page limit ${limit}, `
    + `repair every ${repairEveryTicks} ticks). Ctrl+C or SIGTERM stops it after the current cycle.`);
  let failureStreak = 0;
  let tick = 0;
  let additionalPoolSourcesReady = false;
  let indexesPending = true;
  let lastIndexCheckAt = 0;
  // Envio creates a raw table with its first event and does not build its declared indexes while catching up; see ensureEnvioIndexes.ts.
  // Check once at startup, then at most every 5 minutes ONLY while some raw tables have not been created yet.
  const ensureIndexes = async () => {
    const now = Date.now();
    if (!indexesPending || (lastIndexCheckAt > 0 && now - lastIndexCheckAt < indexCheckIntervalMs)) return;
    lastIndexCheckAt = now;
    try {
      const result = await ensureEnvioReadIndexes(envioPool);
      if (result.created.length) console.log('Envio read indexes created:', result.created);
      indexesPending = result.skippedMissingTables.length > 0;
    } catch (error) {
      console.error('Creating Envio read indexes failed (will retry):', error instanceof Error ? error.message : error);
    }
  };
  let lastIdleProgressAt = Date.now();
  while (!stopping) {
    const startedAt = new Date().toISOString();
    await ensureIndexes();
    let hasBacklogPage: boolean;
    try {
      // Read Envio's chain_metadata ONCE per tick and share the same fence across launches, V4 pools, and V3/V2 pools.
      const progress = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
      const { tail, history } = await runIncrementalCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress });
      if (additionalPoolSourcesAllowed && tick % 30 === 0) {
        additionalPoolSourcesReady = await additionalPoolRawTablesReady(envioPool);
      }
      const poolTables = { initialize: tables.v4.rawV4InitializeTable, swap: tables.v4.rawV4SwapTable };
      // V4 pool catalog and V3/V2 additional pools use disjoint protocols and cursors: sync them concurrently.
      const [poolPages, additionalPoolPages] = await Promise.all([
        runPoolCatalogCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, tables: poolTables, progress }),
        additionalPoolSourcesReady
          ? runAdditionalPoolCatalogCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress })
          : Promise.resolve(null),
      ]);
      failureStreak = 0;
      const hasStreamProgress = (report: typeof tail) => Object.values(report.results)
        .some((result) => (result?.applied ?? 0) > 0 || (result?.unresolved ?? 0) > 0);
      const hasFullStreamPage = (report: typeof tail) => Object.values(report.results)
        .some((result) => ((result?.applied ?? 0) + (result?.unresolved ?? 0) + (result?.skipped ?? 0)) >= limit);
      const hasPoolProgress = (pages: typeof poolPages | NonNullable<typeof additionalPoolPages>) =>
        pages.some((page) => page.applied > 0 || page.pending > 0);
      const hasFullPoolPage = (pages: typeof poolPages | NonNullable<typeof additionalPoolPages>) =>
        pages.some((page) => (page.applied + page.pending) >= limit);
      hasBacklogPage = hasFullStreamPage(tail) || hasFullStreamPage(history)
        || hasFullPoolPage(poolPages) || (additionalPoolPages !== null && hasFullPoolPage(additionalPoolPages));
      const madeProgress = hasStreamProgress(tail) || hasStreamProgress(history)
        || hasPoolProgress(poolPages) || (additionalPoolPages !== null && hasPoolProgress(additionalPoolPages));
      if (madeProgress) {
        console.log(`[${startedAt}] Envio incremental progress:`, { tail: tail.results, history: history.results,
          v4Pools: poolPages, additionalPools: additionalPoolPages });
        lastIdleProgressAt = Date.now();
      } else if (Date.now() - lastIdleProgressAt >= 5 * 60_000) {
        console.log(`[${startedAt}] Envio incremental idle heartbeat: no rows applied; tick ${tick}`);
        lastIdleProgressAt = Date.now();
      }
      tick += 1;
      if (tick % repairEveryTicks === 0) {
        const repairProgress = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
        const [repairReport, poolRepair, additionalPoolRepair] = await Promise.all([
          runRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, progress: repairProgress }),
          runPoolCatalogRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, tables: poolTables, progress: repairProgress }),
          additionalPoolSourcesReady
            ? runAdditionalPoolCatalogRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, progress: repairProgress })
            : Promise.resolve(null),
        ]);
        if (repairReport.changedLaunchKeys.length || poolRepair.removedPools || poolRepair.removedSwaps
          || additionalPoolRepair?.some((result) => result.removedPools || result.removedSwaps)) {
          console.log(`[${startedAt}] Envio reorg repair applied changes:`, { launches: repairReport.changedLaunchKeys.length,
            v4Pools: poolRepair, additionalPools: additionalPoolRepair });
        }
      }
    } catch (error) {
      failureStreak += 1;
      console.error(`[${startedAt}] Envio incremental sync cycle failed (streak ${failureStreak}), backing off:`, error);
      if (stopping) break;
      await interruptibleSleep(backoffWithJitter(failureStreak));
      continue;
    }
    if (stopping) break;
    // Drain backfill/catch-up pages immediately without artificial sleep; sleep only once caught up.
    if (!hasBacklogPage) await interruptibleSleep(tailIntervalMs);
  }
}

await (metadataStop ?? metadataLoop?.stop());
await (priceStop ?? priceLoop?.stop());
await pool.end();
await envioPool.end();
console.log('Envio staging sync loop stopped.');
