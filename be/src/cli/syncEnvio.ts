import { and, eq } from 'drizzle-orm';
import { createDatabase } from '../db/client.js';
import { envioSyncCursors, poolSyncCursors } from '../db/schema.js';
import { createChainPublicClient } from '../chains/clients.js';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import {
  additionalPoolRawTablesReady,
  ponsV3RawTablesReady,
  runAdditionalPoolCatalogCycle,
  runAdditionalPoolCatalogRepairCycle,
  runIncrementalCycle,
  runPoolCatalogCycle,
  runPoolCatalogRepairCycle,
  runRepairCycle,
  type EnvioChainProgress,
} from '../envioSync/syncAll.js';
import { ensureRegisteredSources } from '../envioSync/ensureSources.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv, readEnvioProgress, recordEnvioChainProgress } from '../envioSync/envioDb.js';
import {
  createEnvioGraphqlPageCache,
  createEnvioGraphqlRateLimiter,
  EnvioGraphqlClient,
  ENVIO_GRAPHQL_MAX_PAGE_SIZE,
  type EnvioBatchPageRequest,
} from '../envioSync/envioGraphql.js';
import { getPonsFactorySources } from '../launchpads/pons/sourceRegistry.js';
import { streamsFor } from '../envioSync/incrementalCursor.js';
import { clearNonPonsCaches, DEFAULT_STREAM_TABLES } from '../envioSync/incrementalSync.js';
import { repriceNullPricedV4TradesFromPoolTrades } from '../envioSync/repriceV4Trades.js';
import { DEFAULT_POOL_TABLES } from '../pools/syncV4Pools.js';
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

function backoffWithJitter(attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
  return base + Math.floor(Math.random() * base * 0.5);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const envioGraphqlUrl = process.env.ENVIO_GRAPHQL_URL;
if (!envioGraphqlUrl) {
  throw new Error('ENVIO_GRAPHQL_URL is required (e.g. https://indexer.dev.hyperindex.xyz/<id>/v1/graphql)');
}
const chainId = positiveIntEnv('ENVIO_CHAIN_ID', DEFAULT_CHAIN_ID, 1);
const chainConfig = getChainConfig(chainId);
if (!chainConfig) throw new Error(`Unsupported ENVIO_CHAIN_ID=${chainId}; register it in be/src/chains/registry.ts first`);

const additionalPoolSourcesAllowed = process.env.ENABLE_ADDITIONAL_POOL_SOURCES !== 'false';
const tailIntervalMs = positiveIntEnv('ENVIO_TAIL_PASS_INTERVAL_MS', 100, 50);
const postCommitDelayMs = positiveIntEnv('ENVIO_TAIL_POST_COMMIT_DELAY_MS', 0, 0);
const backfillTailIntervalMs = positiveIntEnv('ENVIO_TAIL_BACKFILL_INTERVAL_MS', 2_000, 50);
const caughtUpHistoryIntervalMs = positiveIntEnv('ENVIO_HISTORY_CAUGHT_UP_INTERVAL_MS', 0, 0);
const limit = Math.min(positiveIntEnv('ENVIO_INCREMENTAL_PAGE_LIMIT', ENVIO_GRAPHQL_MAX_PAGE_SIZE, 1), ENVIO_GRAPHQL_MAX_PAGE_SIZE);
const explicitRepairTicks = process.env.ENVIO_REPAIR_EVERY_TICKS ? positiveIntEnv('ENVIO_REPAIR_EVERY_TICKS', 30, 1) : null;
const repairIntervalMs = positiveIntEnv('ENVIO_REPAIR_INTERVAL_MS', 10 * 60_000, 10_000);

const { db, pool } = createDatabase(databaseUrl);

// Isolate tail and history micro-batch queues on separate EnvioGraphqlClient instances sharing
// ONE rate-limit pacer and ONE pageCache so caught-up history reuses the exact pages tail just
// prefetched with 0 extra Envio Cloud GraphQL requests (leaving ~100% of the 100 req/min quota to tail).
const sharedLimiter = createEnvioGraphqlRateLimiter(positiveIntEnv('ENVIO_GRAPHQL_MIN_INTERVAL_MS', 600, 0));
const sharedPageCache = createEnvioGraphqlPageCache();
const baseGqlOpts = {
  endpoint: envioGraphqlUrl,
  token: process.env.ENVIO_GRAPHQL_TOKEN || undefined,
  timeoutMs: positiveIntEnv('ENVIO_STATEMENT_TIMEOUT_MS', 30_000, 1_000),
  rateLimiter: sharedLimiter,
};
const tailClient = new EnvioGraphqlClient({ ...baseGqlOpts, pageCache: sharedPageCache });
const historyClient = new EnvioGraphqlClient({
  ...baseGqlOpts,
  microBatchWindowMs: 25,
  historyMultiSlice: true,
  pageCache: sharedPageCache,
});

const metadataClient = createChainPublicClient(chainConfig, process.env);
const quoteFeedRegistry = getQuoteFeedRegistryForChain(chainId);
const metadataBatchLimit = resolveMetadataBatchLimit(process.env.ENVIO_METADATA_BATCH_LIMIT);

let stopping = false;
const metadataLoop = startMetadataEnrichmentLoop(() =>
  enrichMetadataSafely(
    db,
    tailClient,
    metadataClient as never,
    new Date(),
    (event) => {
      if (event.kind === 'enrichment_error' || (event.claimed ?? 0) > 0) console.log('Envio metadata enrichment:', event);
    },
    metadataBatchLimit,
  ),
);
const priceLoop = startPriceEnrichmentLoop(() =>
  maintainRollingWindows(pool, chainId, new Date())
    .catch((error) => console.error('Rolling-window maintenance failed, will retry next tick:', error))
    .then(() => enrichPricesOnce(pool, metadataClient as never, chainId, new Date(), quoteFeedRegistry.resolve))
    .then((report) => { if (report.claimed > 0) console.log('Price enrichment:', report); })
    .catch((error) => console.error('Price enrichment cycle failed, will retry next tick:', error)),
);

let metadataStop: Promise<void> | null = null;
let priceStop: Promise<void> | null = null;
const stop = () => {
  stopping = true;
  metadataStop ??= metadataLoop.stop();
  priceStop ??= priceLoop.stop();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

async function interruptibleSleep(ms: number): Promise<void> {
  let waited = 0;
  while (waited < ms && !stopping) {
    const step = Math.min(1000, ms - waited);
    await new Promise((resolve) => setTimeout(resolve, step));
    waited += step;
  }
}

await ensureRegisteredSources(db, chainId, indexedFromBlockFromEnv());

console.log(
  `Starting Envio Cloud sync loop (chain: ${chainId}, tail: ${tailIntervalMs}ms, page limit: ${limit}, `
  + `${explicitRepairTicks !== null ? `repair every ${explicitRepairTicks} ticks` : `repair every ${Math.round(repairIntervalMs / 1000)}s`}).`,
);

let additionalPoolSourcesReady = additionalPoolSourcesAllowed
  ? await additionalPoolRawTablesReady(tailClient).catch(() => false)
  : false;

const probePonsV3Ready = async (client: EnvioGraphqlClient): Promise<boolean> => {
  try {
    return await ponsV3RawTablesReady(client);
  } catch {
    await interruptibleSleep(500);
    return ponsV3RawTablesReady(client).catch(() => false);
  }
};

let latestProgress: EnvioChainProgress | null = null;
let lastTailBlock: bigint | null = null;
let lastHistoryBlock: bigint | null = null;
const pendingTailFences: bigint[] = [];
const MAX_PENDING_TAIL_FENCES = 8;
let lastIdleProgressAt = Date.now();

const v3Factory = getPonsFactorySources().find((f) => f.version === 'v3' && f.chainId === chainId);
const onPonsV3Enabled = async (options: { resetTail?: boolean } = {}) => {
  clearNonPonsCaches();
  tailClient.clearPageCache();
  historyClient.clearPageCache();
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
  pendingTailFences.length = 0;
  console.log(`Pons V3 detected — V3 instant-launch sync enabled (v4 + pool history rewound to block ${rewindStart}).`);
};

let ponsV3SourcesReady = await probePonsV3Ready(tailClient);
if (ponsV3SourcesReady) {
  const [v3Cursor] = await db.select({ processedWatermark: envioSyncCursors.processedWatermark })
    .from(envioSyncCursors)
    .where(and(eq(envioSyncCursors.chainId, chainId), eq(envioSyncCursors.stream, 'v3-launch'), eq(envioSyncCursors.lane, 'history')));
  if (!v3Cursor || v3Cursor.processedWatermark === null) {
    await onPonsV3Enabled({ resetTail: true });
  } else {
    console.log('Pons V3 detected — V3 instant-launch sync enabled.');
  }
}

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

// Reader/writer repair coordinator: tail and history run concurrently, while periodic or
// rollback-triggered repair drains in-flight lanes before mutating shared cursors/tables.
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
    const repairProgress = await readEnvioProgress(tailClient, undefined, chainId);
    latestProgress = repairProgress;
    const [repairReport, poolRepair, additionalPoolRepair] = await Promise.all([
      runRepairCycle(tailClient, db, chainId, { progress: repairProgress, includeV3: ponsV3SourcesReady }),
      runPoolCatalogRepairCycle(tailClient, db, chainId, { tables: DEFAULT_POOL_TABLES, progress: repairProgress }),
      additionalPoolSourcesReady
        ? runAdditionalPoolCatalogRepairCycle(tailClient, db, chainId, { progress: repairProgress })
        : Promise.resolve(null),
    ]);
    clearNonPonsCaches();
    tailClient.clearPageCache();
    historyClient.clearPageCache();
    const effectiveRollback = reason === 'rollback' || targetRollbackGen > rollbackCompletedGen;
    if (effectiveRollback) {
      await recordEnvioChainProgress(db, chainId, repairProgress.headBlock, undefined, { allowRollback: true });
    }
    rollbackCompletedGen = Math.max(rollbackCompletedGen, targetRollbackGen);
    const hadChanges = repairReport.changedLaunchKeys.length > 0
      || poolRepair.removedPools > 0 || poolRepair.removedSwaps > 0
      || (additionalPoolRepair?.some((result) => result.removedPools > 0 || result.removedSwaps > 0) ?? false);
    if (hadChanges || effectiveRollback) {
      lastTailBlock = null;
      lastHistoryBlock = null;
      pendingTailFences.length = 0;
      console.log(`[${startedAt}] Envio reorg repair (${reason}) applied changes:`, {
        launches: repairReport.changedLaunchKeys.length,
        v4Pools: poolRepair,
        additionalPools: additionalPoolRepair,
      });
    }
  } finally {
    repairGate = null;
    releaseRepair();
  }
  // Self-heal NULL-priced official V4 launch trades outside repairGate so realtime tail is never paused.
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
    requests.push({ key: `v4:${stream}`, table: DEFAULT_POOL_TABLES[stream], chainId, after: cursorAfter(row), limit });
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

// Decoupled fast realtime tail loop: polls _meta + all tail streams in ONE single HTTP round-trip,
// skips all DB work when processedBlock has not advanced, and never stalls behind history backfill.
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
      const prefetchReqs = await buildTailPrefetchRequests();
      const progress = prefetchReqs
        ? await tailClient.pollProgressAndPrefetchPages(chainId, prefetchReqs)
        : await readEnvioProgress(tailClient, undefined, chainId);
      latestProgress = progress;
      if (lastTailBlock !== null && progress.processedBlock === lastTailBlock) {
        failureStreak = 0;
        leaveLane();
        await interruptibleSleep(lastHistoryBlock === null ? Math.max(tailIntervalMs, backfillTailIntervalMs) : tailIntervalMs);
        continue;
      }
      const [{ tail }, poolPages, additionalPoolPages] = await Promise.all([
        runIncrementalCycle(tailClient, db, chainId, { limit, progress, lanes: ['tail'], onRollbackDetected, includeV3: ponsV3SourcesReady }),
        runPoolCatalogCycle(tailClient, db, chainId, { limit, tables: DEFAULT_POOL_TABLES, progress, lanes: ['tail'], onRollbackDetected }),
        additionalPoolSourcesReady
          ? runAdditionalPoolCatalogCycle(tailClient, db, chainId, { limit, progress, lanes: ['tail'], onRollbackDetected })
          : Promise.resolve(null),
      ]);
      failureStreak = 0;
      hasTailBacklog = hasFullStreamPage(tail) || hasFullPoolPage(poolPages)
        || (additionalPoolPages !== null && hasFullPoolPage(additionalPoolPages));
      if (!hasTailBacklog && !hasPendingRollback()) {
        if (lastTailBlock === null || progress.processedBlock > lastTailBlock) {
          lastTailBlock = progress.processedBlock;
          if (lastHistoryBlock !== null) {
            if (pendingTailFences.length >= MAX_PENDING_TAIL_FENCES) pendingTailFences.length = 0;
            pendingTailFences.push(progress.processedBlock);
          }
        }
        wakeHistory();
      }
      const tailHadStreamProgress = hasStreamProgress(tail);
      if (tailHadStreamProgress) {
        metadataLoop.trigger();
        priceLoop.trigger();
      }
      if (tailHadStreamProgress || hasPoolProgress(poolPages) || (additionalPoolPages !== null && hasPoolProgress(additionalPoolPages))) {
        console.log(`[${startedAt}] Envio tail progress (block ${progress.processedBlock}):`, {
          tail: tail.results,
          v4Pools: poolPages.map((p) => p.applied),
          additionalPools: additionalPoolPages?.map((p) => p.applied),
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
        : postCommitDelayMs;
      if (nextWait > 0) await interruptibleSleep(nextWait);
    }
  }
};

// Independent history backfill + periodic reorg repair loop on its own GraphQL micro-batch queue.
const runHistoryLoop = async () => {
  let failureStreak = 0;
  let tick = 0;
  let lastPeriodicRepairAt = Date.now();
  let lastCaughtUpHistoryAt = 0;
  let lastCoverageSyncedAt = 0;
  let pinnedBackfillFence: bigint | null = null;
  const COVERAGE_SYNC_INTERVAL_MS = 5_000;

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
    let hasBacklogPage: boolean;
    let shouldRunPeriodicRepair: boolean;
    const leaveLane = await enterSyncLane();
    try {
      const progress = latestProgress ?? await readEnvioProgress(historyClient, undefined, chainId);
      latestProgress = progress;
      const envioLag = progress.headBlock > progress.processedBlock ? progress.headBlock - progress.processedBlock : 0n;
      if (lastHistoryBlock === null) {
        if (pinnedBackfillFence === null || pinnedBackfillFence > progress.processedBlock) {
          pinnedBackfillFence = progress.processedBlock;
        }
      } else {
        pinnedBackfillFence = null;
      }
      let nextTailFence: bigint | null = null;
      if (lastHistoryBlock !== null) {
        if (lastTailBlock !== null && lastTailBlock - lastHistoryBlock > 64n) {
          // Fell behind by >64 blocks (e.g. transient DB contention): jump straight to latest tail
          // fence in one batch instead of chasing older expired-cache fences one by one.
          pendingTailFences.length = 0;
        } else {
          while (pendingTailFences.length > 0 && pendingTailFences[0]! <= lastHistoryBlock) {
            pendingTailFences.shift();
          }
          nextTailFence = pendingTailFences[0] ?? null;
        }
      }
      const targetBlock = nextTailFence ?? lastTailBlock;
      const historyTarget: EnvioChainProgress = lastHistoryBlock !== null && targetBlock !== null
        ? {
          processedBlock: targetBlock,
          // When stepping through a queued tail fence, evaluate coverage against that fence's head
          // rather than a newer `lastTailBlock` so draining cached fences never flaps coverage status.
          headBlock: (nextTailFence !== null ? targetBlock : (lastTailBlock ?? targetBlock)) + envioLag,
        }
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
      if (additionalPoolSourcesAllowed && !additionalPoolSourcesReady && tick % 30 === 0) {
        try {
          additionalPoolSourcesReady = await additionalPoolRawTablesReady(historyClient);
        } catch { /* transient GraphQL/network error — retry on next probe */ }
      }
      if (!ponsV3SourcesReady && tick % 30 === 0) {
        try {
          if (await ponsV3RawTablesReady(historyClient)) {
            await onPonsV3Enabled();
            ponsV3SourcesReady = true;
          }
        } catch { /* transient GraphQL/network error — retry on next probe */ }
      }
      const skipCoverageSync = lastHistoryBlock !== null && Date.now() - lastCoverageSyncedAt < COVERAGE_SYNC_INTERVAL_MS;
      const [{ history }, poolPages, additionalPoolPages] = await Promise.all([
        runIncrementalCycle(historyClient, db, chainId, {
          limit, progress: historyTarget, lanes: ['history'], onRollbackDetected, includeV3: ponsV3SourcesReady, skipCoverageSync,
        }),
        runPoolCatalogCycle(historyClient, db, chainId, { limit, tables: DEFAULT_POOL_TABLES, progress: historyTarget, lanes: ['history'], onRollbackDetected }),
        additionalPoolSourcesReady
          ? runAdditionalPoolCatalogCycle(historyClient, db, chainId, { limit, progress: historyTarget, lanes: ['history'], onRollbackDetected })
          : Promise.resolve(null),
      ]);
      if (!skipCoverageSync) lastCoverageSyncedAt = Date.now();
      failureStreak = 0;
      hasBacklogPage = hasFullStreamPage(history) || hasFullPoolPage(poolPages, historyTarget.processedBlock)
        || (additionalPoolPages !== null && hasFullPoolPage(additionalPoolPages, historyTarget.processedBlock));
      if (!hasBacklogPage && !hasPendingRollback()) {
        if (pinnedBackfillFence !== null && pinnedBackfillFence < progress.processedBlock) {
          pinnedBackfillFence = null;
          hasBacklogPage = true;
        } else {
          pinnedBackfillFence = null;
          lastHistoryBlock = historyTarget.processedBlock;
          if (pendingTailFences[0] === historyTarget.processedBlock) pendingTailFences.shift();
          lastCaughtUpHistoryAt = Date.now();
        }
      }
      const historyHadStreamProgress = hasStreamProgress(history);
      if (historyHadStreamProgress) {
        metadataLoop.trigger();
        priceLoop.trigger();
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
    if (!hasBacklogPage && !hasPendingRollback() && pendingTailFences.length === 0) await sleepHistory(tailIntervalMs);
  }
};

await Promise.all([runTailLoop(), runHistoryLoop()]);

await (metadataStop ?? metadataLoop.stop());
await (priceStop ?? priceLoop.stop());
await pool.end();
await tailClient.end();
await historyClient.end();
console.log('Envio Cloud sync loop stopped.');
