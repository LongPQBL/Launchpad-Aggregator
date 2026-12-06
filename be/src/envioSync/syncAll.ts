import type { Pool } from 'pg';
import { eq } from 'drizzle-orm';
import { DEFAULT_CHAIN_ID } from '../chains/registry.js';
import { launches } from '../db/schema.js';
import { invalidateLaunchVolume } from '../market/launchVolume/store.js';
import type { Database } from '../db/client.js';
import { syncV1LegacyOnce, syncV1LegacyToReal, DEFAULT_ENVIO_TABLES, type EnvioTableNames } from './runSync.js';
import { syncV2Once, syncV2ToReal, DEFAULT_ENVIO_V2_TABLES, type EnvioV2TableNames } from './runSyncV2.js';
import { syncV4Once, syncV4ToReal, DEFAULT_ENVIO_V4_TABLES, type EnvioV4TableNames } from './runSyncV4.js';
import { readEnvioProgress, recordEnvioChainProgress } from './envioDb.js';
import { isEnvioGraphqlClient, type EnvioReadSource } from './envioGraphql.js';
import { clearNonPonsCaches, DEFAULT_STREAM_TABLES, runTailPass, runHistoryPass, retryUnresolvedEvents, syncSourceCoverage, type SyncReport } from './incrementalSync.js';
import { repairEnvioWindow, recordRepairOutcome, type RepairReport } from './incrementalRepair.js';
import { streamsFor, detectEnvioRollback, type Lane, type Stream } from './incrementalCursor.js';
import { listDueUnresolvedStreams } from './unresolvedEvents.js';
import { DEFAULT_POOL_TABLES, detectV4PoolRollback, repairPoolWindow, resolveV4PoolCursorState, syncV4PoolPage, updatePoolCoverage,
  type PoolRepairReport, type PoolSyncPageResult, type PoolStream } from '../pools/syncV4Pools.js';
import { detectAdditionalPoolRollback, ensureAdditionalPoolSourceAudit, repairV3V2PoolWindow, resolveAdditionalPoolCursorState,
  syncV3V2PoolPage, updateAdditionalPoolCoverage, DEFAULT_ADDITIONAL_POOL_TABLES, type AdditionalPoolStream } from '../pools/syncV3V2Pools.js';

export interface AllSyncTables {
  v1: EnvioTableNames;
  v2: EnvioV2TableNames;
  v4: EnvioV4TableNames;
}

export type SyncTarget = 'staging' | 'real';

export function resolveSyncTablesFromEnv(): AllSyncTables {
  const progressTable = process.env.ENVIO_PROGRESS_TABLE;
  return {
    v1: {
      rawLaunchTable: process.env.ENVIO_RAW_LAUNCH_TABLE ?? DEFAULT_ENVIO_TABLES.rawLaunchTable,
      rawSwapTable: process.env.ENVIO_RAW_SWAP_TABLE ?? DEFAULT_ENVIO_TABLES.rawSwapTable,
      ...(progressTable ? { progressTable } : {}),
    },
    v2: {
      rawLaunchV2Table: process.env.ENVIO_RAW_LAUNCH_V2_TABLE ?? DEFAULT_ENVIO_V2_TABLES.rawLaunchV2Table,
      rawCurveTradeTable: process.env.ENVIO_RAW_CURVE_TRADE_TABLE ?? DEFAULT_ENVIO_V2_TABLES.rawCurveTradeTable,
      rawCurveBuybackTable: process.env.ENVIO_RAW_CURVE_BUYBACK_TABLE ?? DEFAULT_ENVIO_V2_TABLES.rawCurveBuybackTable,
      rawLifecycleTable: process.env.ENVIO_RAW_LIFECYCLE_TABLE ?? DEFAULT_ENVIO_V2_TABLES.rawLifecycleTable,
      ...(progressTable ? { progressTable } : {}),
    },
    v4: {
      rawV4InitializeTable: process.env.ENVIO_RAW_V4_INITIALIZE_TABLE ?? DEFAULT_ENVIO_V4_TABLES.rawV4InitializeTable,
      rawV4SwapTable: process.env.ENVIO_RAW_V4_SWAP_TABLE ?? DEFAULT_ENVIO_V4_TABLES.rawV4SwapTable,
      ...(progressTable ? { progressTable } : {}),
    },
  };
}

export async function runAllSyncsOnce(envioPool: Pool, appDb: Database, tables: AllSyncTables, target: SyncTarget = 'staging',
  options: { updateCoverage?: boolean; chainId?: number } = {}) {
  const chainId = options.chainId ?? DEFAULT_CHAIN_ID;
  const v1Result = target === 'real' ? await syncV1LegacyToReal(envioPool, appDb, tables.v1) : await syncV1LegacyOnce(envioPool, appDb, tables.v1);
  const v2Result = target === 'real' ? await syncV2ToReal(envioPool, appDb, tables.v2) : await syncV2Once(envioPool, appDb, tables.v2);
  const v4Result = target === 'real' ? await syncV4ToReal(envioPool, appDb, tables.v4) : await syncV4Once(envioPool, appDb, tables.v4);
  // Only mirrored into envio_chain_progress for the real-table target — the API's safeHead()/
  // coverage() only need to see Envio's head once Envio is (or may become) the actual write path;
  // staging-target runs are a verification tool, not something coverage should react to (final
  // review, Important 3).
  if (target === 'real') {
    const { headBlock } = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
    await recordEnvioChainProgress(appDb, chainId, headBlock);
    // Full-table reconciliation can rewrite trades for any launch, so every launch's cached volume is stale.
    const allLaunches = await appDb.select({ chainId: launches.chainId, tokenAddress: launches.tokenAddress })
      .from(launches).where(eq(launches.chainId, chainId));
    await invalidateLaunchVolume(appDb, allLaunches, new Date());
  } else if (options.updateCoverage) {
    const { headBlock } = await readEnvioProgress(envioPool, tables.v1.progressTable, chainId);
    await recordEnvioChainProgress(appDb, chainId, headBlock);
    await syncSourceCoverage(appDb, chainId, headBlock);
  }
  return { v1Result, v2Result, v4Result };
}

export interface EnvioChainProgress {
  processedBlock: bigint;
  headBlock: bigint;
}

export interface IncrementalSyncDeps {
  tables?: Partial<Record<Stream, string>>;
  limit?: number;
  progressTable?: string;
  /** Optional pre-fetched Envio progress so the sync loop reads `envio.chain_metadata` once per tick instead of 3x. */
  progress?: EnvioChainProgress;
  /** Optional lane subset so realtime `tail` can run independently of slower `history` backfill. Defaults to both. */
  lanes?: readonly Lane[];
  /** Optional coordinator hook for decoupled multi-lane loops: when provided, rollback detection notifies the coordinator instead of mutating shared tables concurrently. */
  onRollbackDetected?: () => void;
  /** Enables optional Pons V3 (`RawLaunchV3`) sync once the Envio deployment exposes `RawLaunchV3`. */
  includeV3?: boolean;
}

/**
 * One bounded tail pass (fresh activity) plus one bounded history pass (backfill), replacing
 * `runAllSyncsOnce`'s full-table reread as the live loop's unit of work — see
 * docs/superpowers/specs/2026-10-05-envio-near-realtime-sync-design.md. `runAllSyncsOnce` remains for
 * offline reconciliation; this is additive, not a replacement of that function. No RPC client is
 * needed here — a new launch's name/symbol/decimals are deferred to the core-metadata enrichment job.
 */
export async function runIncrementalCycle(
  envioPool: EnvioReadSource, appDb: Database, chainId: number, deps: IncrementalSyncDeps = {},
): Promise<{ tail: SyncReport; history: SyncReport }> {
  const { processedBlock, headBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
  const limit = deps.limit ?? 500;
  const lanes = deps.lanes ?? (['tail', 'history'] as const);
  // Scope rollback checks to the active `lanes` so a lagged history fence never mistakes ahead tail cursors for a rollback.
  if (await detectEnvioRollback(appDb, chainId, processedBlock, lanes)) {
    if (deps.onRollbackDetected) {
      deps.onRollbackDetected();
      return {
        tail: { lane: 'tail', fence: processedBlock, results: {} },
        history: { lane: 'history', fence: processedBlock, results: {} },
      };
    }
    await repairEnvioWindow(envioPool, appDb, { chainId, fence: processedBlock, depth: 500n, tables: deps.tables, includeV3: deps.includeV3 });
    clearNonPonsCaches();
    if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
  }
  const passInput = { chainId, envioPool, appDb, fence: processedBlock, limit, tables: deps.tables, includeV3: deps.includeV3 };
  const tail: SyncReport = lanes.includes('tail')
    ? await runTailPass(passInput)
    : { lane: 'tail', fence: processedBlock, results: {} };
  const history: SyncReport = lanes.includes('history')
    ? await runHistoryPass(passInput)
    : { lane: 'history', fence: processedBlock, results: {} };
  // Query distinct due streams once (1 query instead of N empty-table probes per 250ms tick), preserving
  // canonical stream dependency order (launches before swaps/initialize) and falling back to all streams for mocks.
  if (lanes.includes('history') || lanes.length > 1) {
    const activeStreams = streamsFor(deps.includeV3 === true);
    let dueStreams: readonly Stream[] = activeStreams;
    if (typeof (appDb as unknown as { selectDistinct?: unknown })?.selectDistinct === 'function') {
      const dueSet = new Set(await listDueUnresolvedStreams(appDb, chainId, new Date()));
      dueStreams = activeStreams.filter((stream) => dueSet.has(stream));
    }
    for (const stream of dueStreams) {
      await retryUnresolvedEvents(envioPool, appDb, { chainId, stream, limit, tables: deps.tables, includeV3: deps.includeV3 });
    }
    // Advance source coverage first, then mirror chain progress so `envio_chain_progress.head_block`
    // never races ahead of `sources.confirmed_to_block` by a single tail tick and flaps caught-up
    // launches to 'backfilling' (which skips live stats and re-enqueues thousands of volume jobs).
    await (deps.includeV3 ? syncSourceCoverage(appDb, chainId, headBlock, true) : syncSourceCoverage(appDb, chainId, headBlock));
    await recordEnvioChainProgress(appDb, chainId, headBlock);
  }
  return { tail, history };
}

export interface RepairCycleDeps {
  tables?: Partial<Record<Stream, string>>;
  depth?: bigint;
  progressTable?: string;
  progress?: EnvioChainProgress;
  includeV3?: boolean;
}

// All-V4 discovery keeps its own cursor and trade tables so it never changes the official Pons feed.
export async function runPoolCatalogCycle(envioPool: EnvioReadSource, appDb: Database, chainId: number,
  deps: { limit?: number; progressTable?: string; tables?: Partial<Record<PoolStream, string>>; progress?: EnvioChainProgress; lanes?: readonly Lane[]; onRollbackDetected?: () => void } = {},
): Promise<PoolSyncPageResult[]> {
  const { processedBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
  const lanes = deps.lanes ?? (['tail', 'history'] as const);
  if (await detectV4PoolRollback(appDb, chainId, processedBlock, lanes)) {
    if (deps.onRollbackDetected) {
      deps.onRollbackDetected();
      return [];
    }
    await repairPoolWindow(envioPool, appDb, { chainId, fence: processedBlock, depth: 500n, tables: deps.tables });
    if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
  }
  const limit = deps.limit ?? 500;
  const tables = { ...DEFAULT_POOL_TABLES, ...deps.tables };
  const results: PoolSyncPageResult[] = [];
  for (const lane of lanes) {
    const [initState, swapState] = await Promise.all([
      resolveV4PoolCursorState(appDb, { chainId, stream: 'initialize', lane, fence: processedBlock }),
      resolveV4PoolCursorState(appDb, { chainId, stream: 'swap', lane, fence: processedBlock }),
    ]);
    // History swaps stay bounded by initialize watermark during deep backfill; once initialize is caught up
    // (within 500 blocks), prefetch swaps directly to `processedBlock` so both streams finish in one pass.
    const initWm = initState.processedWatermark;
    const swapPrefetchFence = lane === 'history'
      ? (initWm !== null && (processedBlock <= initWm || processedBlock - initWm <= 500n) ? processedBlock : initWm)
      : processedBlock;
    const prefetched = isEnvioGraphqlClient(envioPool)
      ? await envioPool.readRawPagesBatch([
        ...(!initState.beforeHistoryStart && (initState.processedWatermark === null || initState.processedWatermark < processedBlock)
          ? [{ key: 'initialize', table: tables.initialize, chainId, after: initState.after, fence: processedBlock, limit }]
          : []),
        ...(!swapState.beforeHistoryStart && swapPrefetchFence !== null && (swapState.processedWatermark === null || swapState.processedWatermark < swapPrefetchFence)
          ? [{ key: 'swap', table: tables.swap, chainId, after: swapState.after, fence: swapPrefetchFence, limit }]
          : []),
      ])
      : null;
    const initResult = await syncV4PoolPage(envioPool, appDb, {
      chainId, lane, stream: 'initialize', fence: processedBlock, limit, tables: deps.tables,
      prefetchedPage: prefetched?.get('initialize'),
    });
    results.push(initResult);
    const swapFence = lane === 'history' ? initResult.processedWatermark : processedBlock;
    const usePrefetchedSwap = prefetched?.has('swap') === true && swapPrefetchFence !== null && swapPrefetchFence === swapFence;
    results.push(await syncV4PoolPage(envioPool, appDb, {
      chainId, lane, stream: 'swap', fence: usePrefetchedSwap ? swapPrefetchFence : swapFence, limit, tables: deps.tables,
      prefetchedPage: usePrefetchedSwap ? prefetched!.get('swap') : undefined,
    }));
  }
  if (lanes.includes('history')) await updatePoolCoverage(appDb, chainId, processedBlock);
  return results;
}

export async function runPoolCatalogRepairCycle(envioPool: EnvioReadSource, appDb: Database, chainId: number,
  deps: { depth?: bigint; progressTable?: string; tables?: Partial<Record<PoolStream, string>>; progress?: EnvioChainProgress } = {},
): Promise<PoolRepairReport> {
  const { processedBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
  return repairPoolWindow(envioPool, appDb, { chainId, fence: processedBlock,
    depth: deps.depth ?? 500n, tables: deps.tables });
}

/** V3/V2 raw streams use independent cursors. API visibility stays behind the source parity audit. */
export async function runAdditionalPoolCatalogCycle(envioPool: EnvioReadSource, appDb: Database, chainId: number,
  deps: { limit?: number; progressTable?: string; progress?: EnvioChainProgress; lanes?: readonly Lane[]; onRollbackDetected?: () => void } = {}) {
  const { processedBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
  const lanes = deps.lanes ?? (['tail', 'history'] as const);
  if (await detectAdditionalPoolRollback(appDb, chainId, processedBlock, lanes)) {
    if (deps.onRollbackDetected) {
      deps.onRollbackDetected();
      return [];
    }
    await Promise.all((['uniswap_v3', 'uniswap_v2'] as const).map((source) =>
      repairV3V2PoolWindow(envioPool, appDb, { chainId, source, fence: processedBlock, depth: 500n })));
    if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
  }
  await ensureAdditionalPoolSourceAudit(appDb, chainId);
  const limit = deps.limit ?? 500;
  const streams: AdditionalPoolStream[] = ['v3_created', 'v2_created', 'v3_swap', 'v2_swap'];
  const results = [];
  for (const lane of lanes) {
    const states = new Map(await Promise.all(streams.map(async (stream) =>
      [stream, await resolveAdditionalPoolCursorState(appDb, { chainId, stream, lane, fence: processedBlock })] as const)));
    const prefetchFenceOf = (stream: AdditionalPoolStream): bigint | null => {
      if (lane !== 'history') return processedBlock;
      const parentWm = stream === 'v3_swap'
        ? states.get('v3_created')!.processedWatermark
        : stream === 'v2_swap'
          ? states.get('v2_created')!.processedWatermark
          : null;
      if (stream === 'v3_swap' || stream === 'v2_swap') {
        return parentWm !== null && (processedBlock <= parentWm || processedBlock - parentWm <= 500n)
          ? processedBlock
          : parentWm;
      }
      return processedBlock;
    };
    const prefetched = isEnvioGraphqlClient(envioPool)
      ? await envioPool.readRawPagesBatch(streams.flatMap((stream) => {
        const state = states.get(stream)!;
        if (state.beforeHistoryStart) return [];
        const fence = prefetchFenceOf(stream);
        if (fence === null) return [];
        if (state.processedWatermark !== null && state.processedWatermark >= fence) return [];
        return [{ key: stream, table: DEFAULT_ADDITIONAL_POOL_TABLES[stream], chainId, after: state.after, fence, limit }];
      }))
      : null;
    const latestWatermarks = new Map<AdditionalPoolStream, bigint>();
    for (const stream of streams) {
      const fence = lane === 'history' && stream === 'v3_swap'
        ? (latestWatermarks.get('v3_created') ?? processedBlock)
        : lane === 'history' && stream === 'v2_swap'
          ? (latestWatermarks.get('v2_created') ?? processedBlock)
          : processedBlock;
      const prefetchedFence = prefetchFenceOf(stream);
      const usePrefetched = prefetched?.has(stream) === true && prefetchedFence !== null && prefetchedFence === fence;
      const result = await syncV3V2PoolPage(envioPool, appDb, {
        chainId, stream, lane, fence: usePrefetched ? prefetchedFence : fence, limit,
        prefetchedPage: usePrefetched ? prefetched!.get(stream) : undefined,
      });
      latestWatermarks.set(stream, result.processedWatermark);
      results.push(result);
    }
  }
  if (lanes.includes('history')) await updateAdditionalPoolCoverage(appDb, chainId, processedBlock);
  return results;
}

export async function runAdditionalPoolCatalogRepairCycle(envioPool: EnvioReadSource, appDb: Database, chainId: number,
  deps: { depth?: bigint; progressTable?: string; progress?: EnvioChainProgress } = {}) {
  const { processedBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
  return Promise.all((['uniswap_v3', 'uniswap_v2'] as const).map((source) => repairV3V2PoolWindow(
    envioPool, appDb, { chainId, source, fence: processedBlock, depth: deps.depth ?? 500n })));
}

export async function additionalPoolRawTablesReady(envioPool: EnvioReadSource): Promise<boolean> {
  if (isEnvioGraphqlClient(envioPool)) return envioPool.checkAdditionalPoolTablesReady();
  const names = Object.values(DEFAULT_ADDITIONAL_POOL_TABLES);
  const result = await envioPool.query('SELECT count(*)::integer AS present FROM unnest($1::text[]) AS raw(name) WHERE to_regclass(raw.name) IS NOT NULL',
    [names]);
  return Number(result.rows[0]?.present) === names.length;
}

export async function ponsV3RawTablesReady(envioPool: EnvioReadSource): Promise<boolean> {
  if (isEnvioGraphqlClient(envioPool)) return envioPool.checkPonsV3TablesReady();
  const result = await envioPool.query('SELECT to_regclass($1) IS NOT NULL AS present', [DEFAULT_STREAM_TABLES['v3-launch']]);
  return result.rows[0]?.present === true;
}

/**
 * Bounded reorg repair over the last `depth` blocks (default 500 — the standard reorg safety margin).
 * Records its own success/failure into envio_repair_state so a silently-failing repair worker stays
 * observable through the coverage API, then rethrows — the caller's own retry/backoff is unchanged.
 */
export async function runRepairCycle(envioPool: EnvioReadSource, appDb: Database, chainId: number, deps: RepairCycleDeps = {}): Promise<RepairReport> {
  try {
    const { processedBlock } = deps.progress ?? await readEnvioProgress(envioPool, deps.progressTable, chainId);
    const report = await repairEnvioWindow(envioPool, appDb, { chainId, fence: processedBlock, depth: deps.depth ?? 500n, tables: deps.tables, includeV3: deps.includeV3 });
    clearNonPonsCaches();
    if (isEnvioGraphqlClient(envioPool)) envioPool.clearPageCache();
    await recordRepairOutcome(appDb, chainId, new Date(), null);
    return report;
  } catch (error) {
    await recordRepairOutcome(appDb, chainId, new Date(), error).catch(() => { /* best-effort; the original error still propagates */ });
    throw error;
  }
}
