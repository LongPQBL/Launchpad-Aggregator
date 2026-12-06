import { Pool } from 'pg';
import { and, eq } from 'drizzle-orm';
import { createDatabase } from '../db/client.js';
import { envioSyncCursors, poolSyncCursors } from '../db/schema.js';
import { createChainPublicClient } from '../chains/clients.js';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import { resolveSyncTablesFromEnv, runAllSyncsOnce, runIncrementalCycle, runRepairCycle,
  runPoolCatalogCycle, runPoolCatalogRepairCycle, runAdditionalPoolCatalogCycle,
  runAdditionalPoolCatalogRepairCycle, additionalPoolRawTablesReady, ponsV3RawTablesReady } from '../envioSync/syncAll.js';
import { ensureRegisteredSources } from '../envioSync/ensureSources.js';
import { ensureEnvioReadIndexes, envioTablesPresent } from '../envioSync/ensureEnvioIndexes.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv, readEnvioProgress, recordEnvioChainProgress } from '../envioSync/envioDb.js';
import { createEnvioGraphqlPageCache, createEnvioGraphqlRateLimiter, EnvioGraphqlClient, ENVIO_GRAPHQL_MAX_PAGE_SIZE, isEnvioGraphqlClient, type EnvioBatchPageRequest, type EnvioReadSource } from '../envioSync/envioGraphql.js';
import { getPonsFactorySources } from '../launchpads/pons/sourceRegistry.js';
import { streamsFor } from '../envioSync/incrementalCursor.js';
import { clearNonPonsCaches, DEFAULT_STREAM_TABLES } from '../envioSync/incrementalSync.js';
import { repriceNullPricedV4TradesFromPoolTrades } from '../envioSync/repriceV4Trades.js';
import { DEFAULT_ADDITIONAL_POOL_TABLES, type AdditionalPoolStream } from '../pools/syncV3V2Pools.js';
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
const envioGraphqlUrl = process.env.ENVIO_GRAPHQL_URL;
const envioDatabaseUrl = process.env.ENVIO_DATABASE_URL;
if (!envioGraphqlUrl && !envioDatabaseUrl) {
  throw new Error('ENVIO_GRAPHQL_URL or ENVIO_DATABASE_URL is required');
}
const chainId = positiveIntEnv('ENVIO_CHAIN_ID', DEFAULT_CHAIN_ID, 1);
const chainConfig = getChainConfig(chainId);
if (!chainConfig) throw new Error(`Unsupported ENVIO_CHAIN_ID=${chainId}; register it in be/src/chains/registry.ts first`);
const intervalMs = positiveIntEnv('ENVIO_SYNC_LOOP_INTERVAL_MS', 900_000, 100);
const syncTarget = (process.env.ENVIO_SYNC_TARGET ?? 'staging') as 'staging' | 'real';
const additionalPoolSourcesAllowed = process.env.ENABLE_ADDITIONAL_POOL_SOURCES !== 'false';
if (syncTarget !== 'staging' && syncTarget !== 'real') throw new Error('ENVIO_SYNC_TARGET must be "staging" or "real"');
if (syncTarget === 'staging' && envioGraphqlUrl && !envioDatabaseUrl) {
  throw new Error('ENVIO_GRAPHQL_URL requires ENVIO_SYNC_TARGET=real');
}

const { db, pool } = createDatabase(databaseUrl);
// Prefer Envio Cloud GraphQL when ENVIO_GRAPHQL_URL is configured (real target); otherwise connect directly to Envio Postgres.
// For GraphQL mode, isolate tail and history micro-batch queues on separate EnvioGraphqlClient instances sharing
// one rate-limit pacer so slow multi-million-block history backfills never coalesce into realtime tail queries.
let envioPool: EnvioReadSource;
let historyEnvioPool: EnvioReadSource;
if (envioGraphqlUrl && syncTarget === 'real') {
  const sharedLimiter = createEnvioGraphqlRateLimiter(positiveIntEnv('ENVIO_GRAPHQL_MIN_INTERVAL_MS', 600, 0));
  const baseGqlOpts = {
    endpoint: envioGraphqlUrl,
    token: process.env.ENVIO_GRAPHQL_TOKEN || undefined,
    timeoutMs: positiveIntEnv('ENVIO_STATEMENT_TIMEOUT_MS', 30_000, 1_000),
    rateLimiter: sharedLimiter,
  };
  // Keep tail and history page caches strictly isolated: tail's 1-RTT pollProgressAndPrefetchPages
  // reads without an upper blockNumber fence, while authoritative history must ALWAYS fetch fenced pages.
  // Use a 25ms micro-batch window on history so incremental + V4 + V3/V2 pool streams coalesce into 1 HTTP request.
  envioPool = new EnvioGraphqlClient({ ...baseGqlOpts, pageCache: createEnvioGraphqlPageCache() });
  historyEnvioPool = new EnvioGraphqlClient({ ...baseGqlOpts, microBatchWindowMs: 25, historyMultiSlice: true, pageCache: createEnvioGraphqlPageCache() });
} else {
  // WAN-hardened pool for Envio Cloud / remote Postgres: TCP keep-alive prevents silent NAT socket drops,
  // bounded statement timeout prevents hung pages from wedging the realtime loop, and configurable max supports parallel pool syncs.
  const pgEnvioPool = new Pool({
    connectionString: envioDatabaseUrl,
    max: positiveIntEnv('ENVIO_POOL_MAX', 8, 4),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 15_000,
    statement_timeout: positiveIntEnv('ENVIO_STATEMENT_TIMEOUT_MS', 60_000, 1_000),
  });
  pgEnvioPool.on('error', (error) => {
    console.error('Envio DB idle pool error (will reconnect):', error instanceof Error ? error.message : String(error));
  });
  envioPool = pgEnvioPool;
  historyEnvioPool = pgEnvioPool;
}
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
      const { v1Result, v2Result, v4Result } = await runAllSyncsOnce(envioPool as Pool, db, tables, syncTarget,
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
  const tailIntervalMs = positiveIntEnv('ENVIO_TAIL_PASS_INTERVAL_MS', isEnvioGraphqlClient(envioPool) ? 700 : 250, 50);
  // Envio Cloud commits batches roughly every ~1s; sleeping briefly right after a fresh commit skips
  // guaranteed-empty polls in the first half of the next commit cycle, keeping request rate well below
  // Envio Cloud's 100 req/60s threshold while still catching the next commit right as it lands.
  const postCommitDelayMs = positiveIntEnv('ENVIO_TAIL_POST_COMMIT_DELAY_MS', isEnvioGraphqlClient(envioPool) ? 700 : 0, 0);
  // While deep history backfill is running (`lastHistoryBlock === null`), pace GraphQL tail to ~2s so
  // live events still land within ~2s while history gets ~70% of the Envio Cloud request budget.
  const backfillTailIntervalMs = positiveIntEnv('ENVIO_TAIL_BACKFILL_INTERVAL_MS', isEnvioGraphqlClient(envioPool) ? 2_000 : tailIntervalMs, 50);
  // Once caught up, tail already delivers <1s live launches/pools/trades; confirm history watermarks
  // every ~2s on GraphQL (well inside the 64-block coverage tolerance) so tail owns the sub-second quota.
  const caughtUpHistoryIntervalMs = positiveIntEnv('ENVIO_HISTORY_CAUGHT_UP_INTERVAL_MS', isEnvioGraphqlClient(envioPool) ? 2_000 : 0, 0);
  const requestedLimit = positiveIntEnv(
    'ENVIO_INCREMENTAL_PAGE_LIMIT',
    isEnvioGraphqlClient(envioPool) ? ENVIO_GRAPHQL_MAX_PAGE_SIZE : 5000,
    1,
  );
  // Hasura caps GraphQL responses at 1,000 rows; capping `limit` keeps page-full watermark detection exact.
  const limit = isEnvioGraphqlClient(envioPool) ? Math.min(requestedLimit, ENVIO_GRAPHQL_MAX_PAGE_SIZE) : requestedLimit;
  // Reorg repair compares a whole ~500-block window per stream — materially heavier than one bounded
  // tail page, and pauses the tail lane while it reconciles cursors. Run periodic sweeps on a
  // wall-clock interval (default 10m) rather than every N fast ticks so realtime tail stays smooth;
  // actual rollbacks still trigger an immediate exclusive repair via `onRollbackDetected`.
  const explicitRepairTicks = process.env.ENVIO_REPAIR_EVERY_TICKS ? positiveIntEnv('ENVIO_REPAIR_EVERY_TICKS', 30, 1) : null;
  const repairIntervalMs = positiveIntEnv('ENVIO_REPAIR_INTERVAL_MS', 10 * 60_000, 10_000);
  const indexCheckIntervalMs = 5 * 60_000;
  console.log(`Starting Envio incremental sync loop (chain: ${chainId}, source: ${isEnvioGraphqlClient(envioPool) ? 'graphql' : 'postgres'}, `
    + `target: real, tail interval ${tailIntervalMs}ms, page limit ${limit}, `
    + `${explicitRepairTicks !== null ? `repair every ${explicitRepairTicks} ticks` : `repair every ${Math.round(repairIntervalMs / 1000)}s`}). Ctrl+C or SIGTERM stops it after the current cycle.`);
  let additionalPoolSourcesReady = additionalPoolSourcesAllowed
    ? await additionalPoolRawTablesReady(envioPool).catch(() => false)
    : false;
  const probePonsV3Ready = async (client: EnvioReadSource): Promise<boolean> => {
    try {
      return await ponsV3RawTablesReady(client);
    } catch {
      await interruptibleSleep(500);
      return await ponsV3RawTablesReady(client).catch(() => false);
    }
  };
  let latestProgress: { processedBlock: bigint; headBlock: bigint } | null = null;
  let lastTailBlock: bigint | null = null;
  let lastHistoryBlock: bigint | null = null;
  let lastIdleProgressAt = Date.now();

  const v3Factory = getPonsFactorySources().find((f) => f.version === 'v3' && f.chainId === chainId);
  const onPonsV3Enabled = async (options: { resetTail?: boolean } = {}) => {
    clearNonPonsCaches();
    if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
    if (historyEnvioPool !== envioPool && isEnvioGraphqlClient(historyEnvioPool)) historyEnvioPool.clearPageCache();
    if (!v3Factory) return;
    const historyStart = historyStartBlockFromEnv();
    const rewindStart = historyStart !== null && historyStart > v3Factory.startBlock ? historyStart : v3Factory.startBlock;
    const rewindWatermark = rewindStart > 0n ? rewindStart - 1n : 0n;
    for (const stream of ['v4-initialize', 'v4-swap'] as const) {
      const [row] = await db.select().from(envioSyncCursors)
        .where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.stream, stream), eq(envioSyncCursors.lane, 'history')));
      if (row && (row.blockNumber > rewindStart || (row.processedWatermark ?? 0n) > rewindWatermark)) {
        await db.update(envioSyncCursors).set({
          blockNumber: rewindStart, logIndex: -1, rawId: '', processedWatermark: rewindWatermark, updatedAt: new Date(),
        }).where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.stream, stream), eq(envioSyncCursors.lane, 'history')));
      }
    }
    // Also rewind pool_sync_cursors so pool_catalog / pool_trades populate all historical Pons V3 V4 pools
    // (and any secondary Uniswap V2/V3 pools of V3 tokens) that the prior non-V3 Envio deployment skipped.
    const poolHistoryStreams = additionalPoolSourcesReady
      ? (['initialize', 'swap', 'v3_created', 'v2_created', 'v3_swap', 'v2_swap'] as const)
      : (['initialize', 'swap'] as const);
    for (const stream of poolHistoryStreams) {
      const [row] = await db.select().from(poolSyncCursors)
        .where(and(eq(poolSyncCursors.chainId, chainId), eq(poolSyncCursors.stream, stream), eq(poolSyncCursors.lane, 'history')));
      if (row && (row.blockNumber > rewindStart || (row.processedWatermark ?? 0n) > rewindWatermark)) {
        await db.update(poolSyncCursors).set({
          blockNumber: rewindStart, logIndex: -1, rawId: '', processedWatermark: rewindWatermark,
        }).where(and(eq(poolSyncCursors.chainId, chainId), eq(poolSyncCursors.stream, stream), eq(poolSyncCursors.lane, 'history')));
      }
    }
    // At startup (before runTailLoop starts), also re-seed V4 tail cursors so recent V3 pools & trades
    // in the last ~500 blocks appear immediately without waiting for the multi-million-block history catchup.
    if (options.resetTail) {
      for (const stream of ['v4-initialize', 'v4-swap'] as const) {
        await db.update(envioSyncCursors).set({
          blockNumber: 0n, logIndex: -1, rawId: '', processedWatermark: null, updatedAt: new Date(),
        }).where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.stream, stream), eq(envioSyncCursors.lane, 'tail')));
      }
      for (const stream of ['initialize', 'swap'] as const) {
        await db.update(poolSyncCursors).set({
          blockNumber: 0n, logIndex: -1, rawId: '', processedWatermark: null,
        }).where(and(eq(poolSyncCursors.chainId, chainId), eq(poolSyncCursors.stream, stream), eq(poolSyncCursors.lane, 'tail')));
      }
      lastTailBlock = null;
    }
    lastHistoryBlock = null;
    console.log(`Pons V3 Envio raw table (RawLaunchV3) detected — V3 instant-launch sync enabled (v4 + pool catalog history rewound to block ${rewindStart}).`);
  };
  let ponsV3SourcesReady = await probePonsV3Ready(envioPool);
  if (ponsV3SourcesReady) {
    const [v3Cursor] = await db.select({ processedWatermark: envioSyncCursors.processedWatermark })
      .from(envioSyncCursors)
      .where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.stream, 'v3-launch'), eq(envioSyncCursors.lane, 'history')));
    if (!v3Cursor || v3Cursor.processedWatermark === null) {
      await onPonsV3Enabled({ resetTail: true });
    } else {
      console.log('Pons V3 Envio raw table (RawLaunchV3) detected — V3 instant-launch sync enabled.');
    }
  }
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
  await ensureIndexes();

  const poolTables = { initialize: tables.v4.rawV4InitializeTable, swap: tables.v4.rawV4SwapTable };
  const hasStreamProgress = (report: { results: Record<string, { applied: number; unresolved: number; skipped?: number } | undefined> }) =>
    Object.values(report.results).some((result) => (result?.applied ?? 0) > 0 || (result?.unresolved ?? 0) > 0);
  const hasFullStreamPage = (
    report: { fence: bigint; results: Record<string, { applied: number; unresolved: number; skipped?: number; watermark?: bigint | null } | undefined> },
  ) =>
    Object.values(report.results).some((result) =>
      ((result?.applied ?? 0) + (result?.unresolved ?? 0) + (result?.skipped ?? 0)) >= limit
      || (result?.watermark !== undefined && (result.watermark === null || result.watermark < report.fence)));
  const hasPoolProgress = (pages: readonly { applied: number; pending: number }[]) =>
    pages.some((page) => page.applied > 0 || page.pending > 0);
  const hasFullPoolPage = (pages: readonly { applied: number; pending: number; processedWatermark?: bigint }[], fence?: bigint) =>
    pages.some((page) =>
      (page.applied + page.pending) >= limit
      || (fence !== undefined && page.processedWatermark !== undefined && page.processedWatermark < fence));

  // Reader/writer repair coordinator: sync lanes (`tail`, `history`) run concurrently, while any
  // periodic OR rollback-triggered repair blocks new lane ticks AND waits for all in-flight lane ticks
  // to drain before modifying shared cursors/tables, then resets cached block watermarks.
  let repairGate: Promise<void> | null = null;
  let activeSyncLanes = 0;
  let drainWaiters: (() => void)[] = [];
  let rollbackRequestedGen = 0;
  let rollbackCompletedGen = 0;
  const hasPendingRollback = () => rollbackRequestedGen > rollbackCompletedGen;

  const enterSyncLane = async (): Promise<() => void> => {
    while (repairGate !== null) await repairGate;
    activeSyncLanes += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSyncLanes -= 1;
      if (activeSyncLanes === 0 && drainWaiters.length > 0) {
        const waiters = drainWaiters;
        drainWaiters = [];
        for (const resolve of waiters) resolve();
      }
    };
  };

  const runExclusiveRepair = async (startedAt: string, reason: 'periodic' | 'rollback'): Promise<void> => {
    if (repairGate !== null) {
      await repairGate;
      return;
    }
    let releaseRepair!: () => void;
    repairGate = new Promise<void>((resolve) => { releaseRepair = resolve; });
    try {
      if (activeSyncLanes > 0) {
        await new Promise<void>((resolve) => { drainWaiters.push(resolve); });
      }
      const targetRollbackGen = rollbackRequestedGen;
      const repairProgress = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
      latestProgress = repairProgress;
      const [repairReport, poolRepair, additionalPoolRepair] = await Promise.all([
        runRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, progress: repairProgress, includeV3: ponsV3SourcesReady }),
        runPoolCatalogRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, tables: poolTables, progress: repairProgress }),
        additionalPoolSourcesReady
          ? runAdditionalPoolCatalogRepairCycle(envioPool, db, chainId, { progressTable: tables.v1.progressTable, progress: repairProgress })
          : Promise.resolve(null),
      ]);
      clearNonPonsCaches();
      if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
      if (historyEnvioPool !== envioPool && isEnvioGraphqlClient(historyEnvioPool)) historyEnvioPool.clearPageCache();
      const effectiveRollback = reason === 'rollback' || targetRollbackGen > rollbackCompletedGen;
      if (effectiveRollback) {
        await recordEnvioChainProgress(db, chainId, repairProgress.headBlock, undefined, { allowRollback: true });
      }
      // Only mark rollback repair complete AFTER all repair cycles and progress rollback succeed,
      // so a transient failure never skips reorg repair on retry.
      rollbackCompletedGen = Math.max(rollbackCompletedGen, targetRollbackGen);
      const hadChanges = repairReport.changedLaunchKeys.length > 0
        || poolRepair.removedPools > 0 || poolRepair.removedSwaps > 0
        || (additionalPoolRepair?.some((result) => result.removedPools > 0 || result.removedSwaps > 0) ?? false);
      if (hadChanges || effectiveRollback) {
        // Force both loops to re-read rewound cursors even on a same-height reorg.
        lastTailBlock = null;
        lastHistoryBlock = null;
      }
      if (hadChanges || effectiveRollback) {
        console.log(`[${startedAt}] Envio reorg repair (${reason}) applied changes:`, { launches: repairReport.changedLaunchKeys.length,
          v4Pools: poolRepair, additionalPools: additionalPoolRepair });
      }
    } finally {
      repairGate = null;
      releaseRepair();
    }
    // Run V4 trade repricing AFTER releasing repairGate so realtime tail sync is never paused.
    try {
      const repricedV4 = await repriceNullPricedV4TradesFromPoolTrades(pool, chainId);
      if (repricedV4.updatedTrades > 0) {
        console.log(`[${startedAt}] Self-healed NULL-priced V4 launch trades:`, repricedV4);
      }
    } catch (error) {
      console.error(`[${startedAt}] V4 trade self-heal failed:`, error);
    }
  };

  const onRollbackDetected = () => {
    rollbackRequestedGen += 1;
  };

  let wakeHistoryWaiter: (() => void) | null = null;
  const wakeHistory = () => {
    const fn = wakeHistoryWaiter;
    wakeHistoryWaiter = null;
    fn?.();
  };
  const sleepHistory = (ms: number): Promise<void> => new Promise((resolve) => {
    if (stopping || ms <= 0) { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (wakeHistoryWaiter === finish) wakeHistoryWaiter = null;
      resolve();
    };
    wakeHistoryWaiter = finish;
    const timer = setTimeout(finish, Math.min(ms, 1000));
  });

  const MAX_INT32 = 2_147_483_647;
  const additionalPoolStreams: readonly AdditionalPoolStream[] = ['v3_created', 'v2_created', 'v3_swap', 'v2_swap'];
  const buildTailPrefetchRequests = async (): Promise<Omit<EnvioBatchPageRequest, 'fence'>[] | null> => {
    const [incRows, poolRows] = await Promise.all([
      db.select().from(envioSyncCursors).where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.lane, 'tail'))),
      db.select().from(poolSyncCursors).where(and(eq(poolSyncCursors.chainId, chainId), eq(poolSyncCursors.lane, 'tail'))),
    ]);
    const incByStream = new Map(incRows.map((row) => [row.stream, row]));
    const poolByStream = new Map(poolRows.map((row) => [row.stream, row]));
    const requests: Omit<EnvioBatchPageRequest, 'fence'>[] = [];
    const cursorAfter = (row: { blockNumber: bigint; logIndex: number; rawId: string; processedWatermark: bigint | null }) =>
      row.processedWatermark !== null && row.processedWatermark > row.blockNumber
        ? { blockNumber: row.processedWatermark, logIndex: MAX_INT32, rawId: '' }
        : { blockNumber: row.blockNumber, logIndex: row.logIndex, rawId: row.rawId };

    for (const stream of streamsFor(ponsV3SourcesReady)) {
      const row = incByStream.get(stream);
      if (!row || row.processedWatermark === null) return null;
      requests.push({ key: stream, table: DEFAULT_STREAM_TABLES[stream], chainId, after: cursorAfter(row), limit });
    }
    for (const stream of ['initialize', 'swap'] as const) {
      const row = poolByStream.get(stream);
      if (!row || row.processedWatermark === null) return null;
      requests.push({ key: `v4:${stream}`, table: poolTables[stream], chainId, after: cursorAfter(row), limit });
    }
    if (additionalPoolSourcesReady) {
      for (const stream of additionalPoolStreams) {
        const row = poolByStream.get(stream);
        if (!row || row.processedWatermark === null) return null;
        requests.push({ key: `add:${stream}`, table: DEFAULT_ADDITIONAL_POOL_TABLES[stream], chainId, after: cursorAfter(row), limit });
      }
    }
    return requests;
  };

  // Decoupled fast realtime tail loop: polls _meta + all tail streams in ONE single HTTP round-trip on
  // GraphQL (seeding shared pageCache for both tail & caught-up history), skips all work when processedBlock
  // has not moved, and NEVER stalls behind slower multi-million-block history backfill passes.
  const runTailLoop = async () => {
    let failureStreak = 0;
    while (!stopping) {
      if (hasPendingRollback()) {
        try {
          await runExclusiveRepair(new Date().toISOString(), 'rollback');
          failureStreak = 0;
        } catch (error) {
          failureStreak += 1;
          console.error(`Envio rollback repair failed (streak ${failureStreak}), backing off:`, error);
          if (stopping) break;
          await interruptibleSleep(backoffWithJitter(failureStreak));
          continue;
        }
      }
      if (stopping) break;
      const startedAt = new Date().toISOString();
      let hasTailBacklog: boolean;
      const leaveLane = await enterSyncLane();
      try {
        let progress: { processedBlock: bigint; headBlock: bigint };
        if (isEnvioGraphqlClient(envioPool)) {
          const prefetchReqs = await buildTailPrefetchRequests();
          progress = prefetchReqs
            ? await envioPool.pollProgressAndPrefetchPages(chainId, prefetchReqs)
            : await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
        } else {
          progress = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
        }
        latestProgress = progress;
        if (lastTailBlock !== null && progress.processedBlock === lastTailBlock) {
          failureStreak = 0;
          leaveLane();
          await interruptibleSleep(lastHistoryBlock === null ? Math.max(tailIntervalMs, backfillTailIntervalMs) : tailIntervalMs);
          continue;
        }
        const [{ tail }, poolPages, additionalPoolPages] = await Promise.all([
          runIncrementalCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress, lanes: ['tail'], onRollbackDetected, includeV3: ponsV3SourcesReady }),
          runPoolCatalogCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, tables: poolTables, progress, lanes: ['tail'], onRollbackDetected }),
          additionalPoolSourcesReady
            ? runAdditionalPoolCatalogCycle(envioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress, lanes: ['tail'], onRollbackDetected })
            : Promise.resolve(null),
        ]);
        failureStreak = 0;
        hasTailBacklog = hasFullStreamPage(tail) || hasFullPoolPage(poolPages)
          || (additionalPoolPages !== null && hasFullPoolPage(additionalPoolPages));
        if (!hasTailBacklog && !hasPendingRollback()) {
          lastTailBlock = progress.processedBlock;
          // Wake history immediately so it consumes the freshly seeded shared pageCache with 0 extra WAN calls.
          wakeHistory();
        }
        const tailHadStreamProgress = hasStreamProgress(tail);
        if (tailHadStreamProgress) {
          metadataLoop?.trigger();
          priceLoop?.trigger();
        }
        if (tailHadStreamProgress || hasPoolProgress(poolPages) || (additionalPoolPages !== null && hasPoolProgress(additionalPoolPages))) {
          console.log(`[${startedAt}] Envio tail progress (block ${progress.processedBlock}):`, {
            tail: tail.results, v4Pools: poolPages.map((p) => p.applied), additionalPools: additionalPoolPages?.map((p) => p.applied),
          });
          lastIdleProgressAt = Date.now();
        }
      } catch (error) {
        failureStreak += 1;
        console.error(`[${startedAt}] Envio tail sync cycle failed (streak ${failureStreak}), backing off:`, error);
        leaveLane();
        if (stopping) break;
        await interruptibleSleep(backoffWithJitter(failureStreak));
        continue;
      } finally {
        leaveLane();
      }
      if (stopping) break;
      if (!hasTailBacklog && !hasPendingRollback()) {
        const nextWait = lastHistoryBlock === null
          ? Math.max(postCommitDelayMs, backfillTailIntervalMs)
          : (postCommitDelayMs > 0 ? postCommitDelayMs : tailIntervalMs);
        await interruptibleSleep(nextWait);
      }
    }
  };

  // Independent history backfill + periodic reorg repair loop: drains backfill continuously on its own
  // isolated GraphQL micro-batch queue without ever blocking or coalescing into realtime tail.
  const runHistoryLoop = async () => {
    let failureStreak = 0;
    let tick = 0;
    let lastPeriodicRepairAt = Date.now();
    let lastCaughtUpHistoryAt = 0;
    // Pin the backfill target fence while deep history is draining so already-caught-up streams
    // stay at `processedWatermark === pinnedBackfillFence` (0 aliases, 0 DB work) and give 100% of
    // the GraphQL multi-slice budget to the remaining backfilling streams.
    let pinnedBackfillFence: bigint | null = null;
    while (!stopping) {
      await ensureIndexes();
      if (hasPendingRollback()) {
        try {
          await runExclusiveRepair(new Date().toISOString(), 'rollback');
          failureStreak = 0;
        } catch (error) {
          failureStreak += 1;
          console.error(`Envio rollback repair failed (streak ${failureStreak}), backing off:`, error);
          if (stopping) break;
          await interruptibleSleep(backoffWithJitter(failureStreak));
          continue;
        }
      }
      if (stopping) break;
      const startedAt = new Date().toISOString();
      let hasBacklogPage: boolean;
      let shouldRunPeriodicRepair: boolean;
      const leaveLane = await enterSyncLane();
      try {
        const progress = latestProgress ?? await readEnvioProgress(historyEnvioPool, tables.v1.progressTable, chainId);
        latestProgress = progress;
        // Once caught up, let tail ingest the brand-new block first (sub-second SSE!) before history confirms its watermark.
        // Anchor headBlock to `lastTailBlock` plus any genuine Envio-side lag (`sourceBlock - progressBlock`), not a newer
        // `progress.headBlock` from a concurrent tail poll, so caught-up sources never flap to 'backfilling' while still
        // honestly reporting 'backfilling' if Envio itself trails the chain head.
        const envioLag = progress.headBlock > progress.processedBlock ? progress.headBlock - progress.processedBlock : 0n;
        if (lastHistoryBlock === null) {
          if (pinnedBackfillFence === null || pinnedBackfillFence > progress.processedBlock) {
            pinnedBackfillFence = progress.processedBlock;
          }
        } else {
          pinnedBackfillFence = null;
        }
        const historyTarget: { processedBlock: bigint; headBlock: bigint } = lastHistoryBlock !== null && lastTailBlock !== null
          ? { processedBlock: lastTailBlock, headBlock: lastTailBlock + envioLag }
          : (pinnedBackfillFence !== null
            ? { processedBlock: pinnedBackfillFence, headBlock: progress.headBlock }
            : progress);
        if (lastHistoryBlock !== null && historyTarget.processedBlock <= lastHistoryBlock) {
          if (Date.now() - lastIdleProgressAt >= 5 * 60_000) {
            console.log(`[${startedAt}] Envio incremental idle heartbeat: caught up at block ${historyTarget.processedBlock}; tick ${tick}`);
            lastIdleProgressAt = Date.now();
          }
          leaveLane();
          await sleepHistory(tailIntervalMs);
          continue;
        }
        if (lastHistoryBlock !== null && caughtUpHistoryIntervalMs > 0) {
          const remaining = caughtUpHistoryIntervalMs - (Date.now() - lastCaughtUpHistoryAt);
          if (remaining > 0) {
            leaveLane();
            await interruptibleSleep(remaining);
            continue;
          }
        }
        // Only probe optional V3/V2 pool and Pons V3 tables until ready; never flip ready=true back to false on a transient error.
        if (additionalPoolSourcesAllowed && !additionalPoolSourcesReady && tick % 30 === 0) {
          try {
            additionalPoolSourcesReady = await additionalPoolRawTablesReady(historyEnvioPool);
          } catch { /* transient GraphQL/network error — retry on next probe */ }
        }
        if (!ponsV3SourcesReady && tick % 30 === 0) {
          try {
            if (await ponsV3RawTablesReady(historyEnvioPool)) {
              await onPonsV3Enabled();
              ponsV3SourcesReady = true;
            }
          } catch { /* transient GraphQL/network error — retry on next probe */ }
        }
        const [{ history }, poolPages, additionalPoolPages] = await Promise.all([
          runIncrementalCycle(historyEnvioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress: historyTarget, lanes: ['history'], onRollbackDetected, includeV3: ponsV3SourcesReady }),
          runPoolCatalogCycle(historyEnvioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, tables: poolTables, progress: historyTarget, lanes: ['history'], onRollbackDetected }),
          additionalPoolSourcesReady
            ? runAdditionalPoolCatalogCycle(historyEnvioPool, db, chainId, { limit, progressTable: tables.v1.progressTable, progress: historyTarget, lanes: ['history'], onRollbackDetected })
            : Promise.resolve(null),
        ]);
        failureStreak = 0;
        hasBacklogPage = hasFullStreamPage(history) || hasFullPoolPage(poolPages, historyTarget.processedBlock)
          || (additionalPoolPages !== null && hasFullPoolPage(additionalPoolPages, historyTarget.processedBlock));
        if (!hasBacklogPage && !hasPendingRollback()) {
          if (pinnedBackfillFence !== null && pinnedBackfillFence < progress.processedBlock) {
            // Finished draining up to the pinned fence; immediately advance to latest head on next tick.
            pinnedBackfillFence = null;
            hasBacklogPage = true;
          } else {
            pinnedBackfillFence = null;
            lastHistoryBlock = historyTarget.processedBlock;
            lastCaughtUpHistoryAt = Date.now();
          }
        }
        const historyHadStreamProgress = hasStreamProgress(history);
        if (historyHadStreamProgress) {
          metadataLoop?.trigger();
          priceLoop?.trigger();
        }
        if (historyHadStreamProgress || hasPoolProgress(poolPages) || (additionalPoolPages !== null && hasPoolProgress(additionalPoolPages))) {
          console.log(`[${startedAt}] Envio history progress (fence ${historyTarget.processedBlock}):`, {
            history: history.results,
            v4Pools: poolPages.map((p) => ({ applied: p.applied, wm: p.processedWatermark })),
            additionalPools: additionalPoolPages?.map((p) => ({ applied: p.applied, wm: p.processedWatermark })),
          });
          lastIdleProgressAt = Date.now();
        }
        tick += 1;
        const repairDue = explicitRepairTicks !== null
          ? tick % explicitRepairTicks === 0
          : Date.now() - lastPeriodicRepairAt >= repairIntervalMs;
        shouldRunPeriodicRepair = repairDue && !hasBacklogPage && !hasPendingRollback();
      } catch (error) {
        failureStreak += 1;
        console.error(`[${startedAt}] Envio history sync cycle failed (streak ${failureStreak}), backing off:`, error);
        leaveLane();
        if (stopping) break;
        await interruptibleSleep(backoffWithJitter(failureStreak));
        continue;
      } finally {
        leaveLane();
      }
      if (shouldRunPeriodicRepair && !stopping) {
        try {
          await runExclusiveRepair(startedAt, 'periodic');
          lastPeriodicRepairAt = Date.now();
        } catch (error) { console.error(`[${startedAt}] Envio periodic reorg repair failed:`, error); }
      }
      if (stopping) break;
      if (!hasBacklogPage && !hasPendingRollback()) await sleepHistory(tailIntervalMs);
    }
  };

  await Promise.all([runTailLoop(), runHistoryLoop()]);
}

await (metadataStop ?? metadataLoop?.stop());
await (priceStop ?? priceLoop?.stop());
await pool.end();
await envioPool.end();
if (historyEnvioPool !== envioPool) await historyEnvioPool.end();
console.log('Envio staging sync loop stopped.');
