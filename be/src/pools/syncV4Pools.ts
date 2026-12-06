import { and, asc, eq, gte, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { Database, DbOrTx } from '../db/client.js';
import { poolCatalog, poolPendingSwaps, poolSyncCursors, poolTrades } from '../db/schema.js';
import { readRawPage, readRawRowsByFieldValues, readRawRowsByIds, readRawWindowKeys, type RawPage } from '../envioSync/incrementalPage.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv } from '../envioSync/envioDb.js';
import type { EnvioReadSource } from '../envioSync/envioGraphql.js';
import type { CursorPosition } from '../envioSync/incrementalCursor.js';
import { upsertVerifiedPool } from './catalog.js';
import { verifyV4Initialize } from './identity.js';
import { notifyChanged, type ChangeNotification } from '../envioSync/notifyChanges.js';

export type PoolStream = 'initialize' | 'swap';
export type PoolLane = 'tail' | 'history';
export const DEFAULT_POOL_TABLES = { initialize: 'envio."RawV4Initialize"', swap: 'envio."RawV4Swap"' };

export interface PoolSyncInput {
  chainId: number;
  stream: PoolStream;
  lane: PoolLane;
  fence: bigint;
  limit: number;
  tables?: Partial<Record<PoolStream, string>>;
  prefetchedPage?: RawPage;
}
export interface PoolSyncPageResult { applied: number; pending: number; cursor: CursorPosition; processedWatermark: bigint }
export interface PoolRepairInput { chainId: number; fence: bigint; depth: bigint; tables?: Partial<Record<PoolStream, string>> }
export interface PoolRepairReport { removedPools: number; removedSwaps: number }

/** Only a fully drained historical scan can certify finalized pool rows. */
export async function updatePoolCoverage(appDb: Database, chainId: number, fence: bigint): Promise<void> {
  const safeFence = fence > 500n ? fence - 500n : 0n;
  const cursors = await appDb.select().from(poolSyncCursors).where(and(eq(poolSyncCursors.chainId, chainId),
    eq(poolSyncCursors.lane, 'history')));
  const complete = (['initialize', 'swap'] as const).every((stream) =>
    cursors.some((row) => row.stream === stream && (row.processedWatermark ?? -1n) >= safeFence));
  const pending = await appDb.select({ rawId: poolPendingSwaps.rawId }).from(poolPendingSwaps)
    .where(and(eq(poolPendingSwaps.chainId, chainId), eq(poolPendingSwaps.protocol, 'uniswap_v4'),
      lte(poolPendingSwaps.blockNumber, safeFence))).limit(1);
  if (complete && pending.length === 0) {
    await appDb.update(poolCatalog).set({ coverageStatus: 'caught_up' }).where(and(
      eq(poolCatalog.chainId, chainId), eq(poolCatalog.protocol, 'uniswap_v4'),
      lte(poolCatalog.blockNumber, safeFence), eq(poolCatalog.coverageStatus, 'backfilling')));
  } else {
    await appDb.update(poolCatalog).set({ coverageStatus: 'backfilling' }).where(and(
      eq(poolCatalog.chainId, chainId), eq(poolCatalog.protocol, 'uniswap_v4'),
      eq(poolCatalog.coverageStatus, 'caught_up')));
  }
}

function position(row: typeof poolSyncCursors.$inferSelect): CursorPosition {
  return { blockNumber: row.blockNumber, logIndex: row.logIndex, rawId: row.rawId };
}
async function claimCursor(db: DbOrTx, input: Pick<PoolSyncInput, 'chainId' | 'stream' | 'lane'>) {
  await db.insert(poolSyncCursors).values(input).onConflictDoNothing();
  const [row] = await db.select().from(poolSyncCursors).where(and(eq(poolSyncCursors.chainId, input.chainId),
    eq(poolSyncCursors.stream, input.stream), eq(poolSyncCursors.lane, input.lane)));
  if (!row) throw new Error('Pool cursor could not be claimed');
  return row;
}

function rawPosition(raw: Record<string, unknown>) {
  return { blockNumber: BigInt(String(raw.blockNumber)), blockHash: String(raw.blockHash),
    txHash: String(raw.txHash), logIndex: Number(raw.logIndex) };
}

async function applyInitialize(tx: DbOrTx, chainId: number, raw: Record<string, unknown>, changes?: ChangeNotification[]): Promise<void> {
  const pool = verifyV4Initialize({
    chainId, poolId: String(raw.poolId), currency0: String(raw.currency0), currency1: String(raw.currency1),
    fee: Number(raw.fee), tickSpacing: Number(raw.tickSpacing), hooks: String(raw.hooks), ...rawPosition(raw),
  });
  if (!pool) throw new Error(`Invalid V4 Initialize Pool ID at raw row ${String(raw.id)}`);
  const inserted = await upsertVerifiedPool(tx, pool);
  if (inserted && changes) {
    const rawTs = raw.timestamp !== undefined && raw.timestamp !== null ? Number(raw.timestamp) : undefined;
    changes.push({
      kind: 'pool.changed', chainId, poolId: pool.poolId, poolTokens: [pool.currency0, pool.currency1],
      ...(rawTs !== undefined && Number.isSafeInteger(rawTs) && rawTs > 0 ? { blockTimestamp: rawTs } : {}),
    });
  }
}

const BULK_CHUNK = 500;

async function applySwapBatch(
  tx: DbOrTx,
  chainId: number,
  rows: readonly Record<string, unknown>[],
  changes?: ChangeNotification[],
): Promise<{ applied: number; pending: number }> {
  if (rows.length === 0) return { applied: 0, pending: 0 };
  // Load every referenced V4 pool in one batched query instead of one SELECT per swap row.
  const distinctPoolIds = [...new Set(rows.map((raw) => String(raw.poolId).toLowerCase()))];
  const poolById = new Map<string, { currency0: string; currency1: string }>();
  for (let i = 0; i < distinctPoolIds.length; i += BULK_CHUNK) {
    const found = await tx.select({
      poolId: poolCatalog.poolId,
      currency0: poolCatalog.currency0,
      currency1: poolCatalog.currency1,
    }).from(poolCatalog).where(and(
      eq(poolCatalog.chainId, chainId),
      eq(poolCatalog.protocol, 'uniswap_v4'),
      inArray(poolCatalog.poolId, distinctPoolIds.slice(i, i + BULK_CHUNK)),
    ));
    for (const pool of found) poolById.set(pool.poolId, { currency0: pool.currency0, currency1: pool.currency1 });
  }

  const tradesToInsert: (typeof poolTrades.$inferInsert)[] = [];
  const metaByKey = new Map<string, { poolId: string; poolTokens: readonly [string, string]; blockTimestamp: number }>();
  const pendingToInsert: (typeof poolPendingSwaps.$inferInsert)[] = [];
  const resolvedRawIds: string[] = [];
  let applied = 0;
  let pending = 0;

  for (const raw of rows) {
    const rawId = String(raw.id);
    const poolId = String(raw.poolId).toLowerCase();
    const pool = poolById.get(poolId);
    if (!pool) {
      pendingToInsert.push({ chainId, rawId, protocol: 'uniswap_v4', poolId, blockNumber: BigInt(String(raw.blockNumber)) });
      pending += 1;
      continue;
    }
    const amount0 = BigInt(String(raw.amount0));
    const amount1 = BigInt(String(raw.amount1));
    const sqrtPriceX96 = BigInt(String(raw.sqrtPriceX96));
    // A swap with a zero side is a real on-chain event but not a trade: skip without stalling sync.
    if (amount0 === 0n || amount1 === 0n) {
      resolvedRawIds.push(rawId);
      applied += 1;
      continue;
    }
    if (amount0 * amount1 >= 0n || sqrtPriceX96 <= 0n) {
      throw new Error(`Invalid V4 Swap amounts at raw row ${rawId}`);
    }
    const event = rawPosition(raw);
    const txHash = event.txHash.toLowerCase();
    const timestamp = Number(raw.timestamp);
    tradesToInsert.push({
      chainId, protocol: 'uniswap_v4', poolId, blockNumber: event.blockNumber,
      blockHash: event.blockHash.toLowerCase(), txHash, logIndex: event.logIndex,
      timestamp, amount0Raw: amount0.toString(), amount1Raw: amount1.toString(),
      sqrtPriceX96: sqrtPriceX96.toString(), traderAddress: String(raw.txFrom).toLowerCase(),
      senderAddress: String(raw.sender).toLowerCase(), fee: Number(raw.fee),
    });
    if (changes) {
      metaByKey.set(`${txHash}:${event.logIndex}`, { poolId, poolTokens: [pool.currency0, pool.currency1], blockTimestamp: timestamp });
    }
    resolvedRawIds.push(rawId);
    applied += 1;
  }

  for (let i = 0; i < tradesToInsert.length; i += BULK_CHUNK) {
    const chunk = tradesToInsert.slice(i, i + BULK_CHUNK);
    if (changes) {
      const inserted = await tx.insert(poolTrades).values(chunk).onConflictDoNothing()
        .returning({ txHash: poolTrades.txHash, logIndex: poolTrades.logIndex });
      for (const row of inserted) {
        const meta = metaByKey.get(`${row.txHash}:${row.logIndex}`);
        if (meta) changes.push({ kind: 'pool.changed', chainId, poolId: meta.poolId, poolTokens: meta.poolTokens, blockTimestamp: meta.blockTimestamp });
      }
    } else {
      await tx.insert(poolTrades).values(chunk).onConflictDoNothing();
    }
  }

  for (let i = 0; i < pendingToInsert.length; i += BULK_CHUNK) {
    await tx.insert(poolPendingSwaps).values(pendingToInsert.slice(i, i + BULK_CHUNK)).onConflictDoNothing();
  }

  if (resolvedRawIds.length > 0) {
    const hasPending = await tx.select({ rawId: poolPendingSwaps.rawId }).from(poolPendingSwaps)
      .where(and(eq(poolPendingSwaps.chainId, chainId), eq(poolPendingSwaps.protocol, 'uniswap_v4'))).limit(1);
    if (hasPending.length > 0) {
      for (let i = 0; i < resolvedRawIds.length; i += BULK_CHUNK) {
        await tx.delete(poolPendingSwaps).where(and(
          eq(poolPendingSwaps.chainId, chainId),
          inArray(poolPendingSwaps.rawId, resolvedRawIds.slice(i, i + BULK_CHUNK)),
        ));
      }
    }
  }
  return { applied, pending };
}

interface PrefetchedPendingSwaps {
  rawRows: Record<string, unknown>[];
  missingIds: string[];
}

/**
 * Selects only resolvable pending swaps (pool already in `pool_catalog` OR created in this page)
 * and batch-fetches their raw rows from Envio BEFORE opening the app-DB transaction so WAN RTT
 * never holds DB locks and uncreated pools never starve resolvable swaps.
 */
async function prefetchPendingSwaps(
  envioPool: EnvioReadSource,
  appDb: Database,
  chainId: number,
  swapTable: string,
  incomingPoolIds: readonly string[],
  limit: number,
): Promise<PrefetchedPendingSwaps> {
  const poolCondition = incomingPoolIds.length > 0
    ? or(isNotNull(poolCatalog.poolId), inArray(poolPendingSwaps.poolId, [...incomingPoolIds]))
    : isNotNull(poolCatalog.poolId);
  const pending = await appDb.select({ rawId: poolPendingSwaps.rawId })
    .from(poolPendingSwaps)
    .leftJoin(poolCatalog, and(
      eq(poolCatalog.chainId, poolPendingSwaps.chainId),
      eq(poolCatalog.protocol, poolPendingSwaps.protocol),
      eq(poolCatalog.poolId, poolPendingSwaps.poolId),
    ))
    .where(and(
      eq(poolPendingSwaps.chainId, chainId),
      eq(poolPendingSwaps.protocol, 'uniswap_v4'),
      poolCondition,
    ))
    .orderBy(asc(poolPendingSwaps.blockNumber), asc(poolPendingSwaps.rawId))
    .limit(limit);
  if (pending.length === 0) return { rawRows: [], missingIds: [] };
  const ids = pending.map((row) => row.rawId);
  const rawById = await readRawRowsByIds(envioPool, swapTable, ids);
  const rawRows: Record<string, unknown>[] = [];
  const missingIds: string[] = [];
  for (const id of ids) {
    const raw = rawById.get(id);
    if (raw) rawRows.push(raw);
    else missingIds.push(id);
  }
  return { rawRows, missingIds };
}

/** True when any V4 pool sync cursor sits ahead of Envio's current processed fence (reorg rollback). */
export async function detectV4PoolRollback(
  appDb: Database,
  chainId: number,
  fence: bigint,
  lanes?: readonly ('tail' | 'history')[],
): Promise<boolean> {
  const cursors = await appDb.select().from(poolSyncCursors).where(and(
    eq(poolSyncCursors.chainId, chainId),
    inArray(poolSyncCursors.stream, ['initialize', 'swap']),
    ...(lanes?.length ? [inArray(poolSyncCursors.lane, [...lanes])] : []),
  ));
  return cursors.some((row) => row.blockNumber > fence || (row.processedWatermark ?? 0n) > fence);
}

/** Compute the next starting cursor for a V4 pool stream/lane (used for GraphQL batch prefetching). */
export async function resolveV4PoolCursorState(
  appDb: Database,
  input: Pick<PoolSyncInput, 'chainId' | 'stream' | 'lane' | 'fence'>,
): Promise<{ after: CursorPosition; processedWatermark: bigint | null; beforeHistoryStart: boolean }> {
  const cursor = await claimCursor(appDb, input);
  let after: CursorPosition;
  let beforeHistoryStart = false;
  if (cursor.processedWatermark !== null) {
    after = cursor.processedWatermark > cursor.blockNumber
      ? { blockNumber: cursor.processedWatermark, logIndex: 2_147_483_647, rawId: '' }
      : position(cursor);
  } else if (input.lane === 'tail') {
    after = { blockNumber: input.fence > 500n ? input.fence - 500n : 0n, logIndex: -1, rawId: '' };
  } else {
    const historyStart = historyStartBlockFromEnv();
    if (historyStart !== null && historyStart > 0n) {
      if (historyStart - 1n > input.fence) {
        beforeHistoryStart = true;
        after = position(cursor);
      } else {
        after = { blockNumber: historyStart - 1n, logIndex: 2_147_483_647, rawId: '' };
      }
    } else {
      after = position(cursor);
    }
  }
  if (!beforeHistoryStart && after.blockNumber > input.fence) {
    throw new Error(`V4 pool cursor (${input.stream}/${input.lane}) at block ${after.blockNumber} exceeds fence ${input.fence}; run repairPoolWindow first`);
  }
  return { after, processedWatermark: cursor.processedWatermark, beforeHistoryStart };
}

/** Apply one bounded raw page and its cursor in the same app-DB transaction. */
export async function syncV4PoolPage(envioPool: EnvioReadSource, appDb: Database, input: PoolSyncInput): Promise<PoolSyncPageResult> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10_000) throw new Error('Invalid pool page limit');
  const tables = { ...DEFAULT_POOL_TABLES, ...input.tables };
  const { after, processedWatermark: existingWatermark, beforeHistoryStart } = await resolveV4PoolCursorState(appDb, input);
  if (beforeHistoryStart) {
    return { applied: 0, pending: 0, cursor: after, processedWatermark: existingWatermark ?? input.fence };
  }
  if (existingWatermark !== null && existingWatermark >= input.fence) {
    return { applied: 0, pending: 0, cursor: after, processedWatermark: existingWatermark };
  }
  const page = input.prefetchedPage ?? await readRawPage(envioPool, { table: tables[input.stream], chainId: input.chainId,
    after, fence: input.fence, limit: input.limit });
  // When windowed history skips pre-window Initialize rows, hydrate any active V4 pool on-demand before applying swaps.
  let onDemandInitializes: Record<string, unknown>[] = [];
  if (input.stream === 'swap' && page.rows.length > 0 && historyStartBlockFromEnv() !== null && indexedFromBlockFromEnv() === null) {
    const distinctPoolIds = [...new Set(page.rows.map((raw) => String(raw.poolId).toLowerCase()))];
    const known = new Set<string>();
    for (let i = 0; i < distinctPoolIds.length; i += BULK_CHUNK) {
      const found = await appDb.select({ poolId: poolCatalog.poolId }).from(poolCatalog).where(and(
        eq(poolCatalog.chainId, input.chainId), eq(poolCatalog.protocol, 'uniswap_v4'),
        inArray(poolCatalog.poolId, distinctPoolIds.slice(i, i + BULK_CHUNK)),
      ));
      for (const row of found) known.add(row.poolId);
    }
    const missing = distinctPoolIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      onDemandInitializes = await readRawRowsByFieldValues(envioPool, tables.initialize, input.chainId, 'poolId', missing);
    }
  }
  const prefetchedPending = input.stream === 'initialize'
    ? await prefetchPendingSwaps(
      envioPool,
      appDb,
      input.chainId,
      tables.swap,
      [...new Set(page.rows.map((raw) => String(raw.poolId).toLowerCase()))],
      input.limit,
    )
    : null;
  let applied = 0;
  let pending = 0;
  const nextPosition = page.lastPosition ?? after;
  const processedWatermark = page.confirmedBlock !== undefined
    ? page.confirmedBlock
    : (page.rows.length === input.limit && page.lastPosition
      ? (page.lastPosition.blockNumber > 0n ? page.lastPosition.blockNumber - 1n : 0n) : input.fence);
  // Only the tail lane announces swaps: the history lane replays old blocks and would flood the stream during a backfill.
  const changes: ChangeNotification[] = [];
  await appDb.transaction(async (tx) => {
    const tailChanges = input.lane === 'tail' ? changes : undefined;
    if (input.stream === 'initialize') {
      for (const raw of page.rows) { await applyInitialize(tx, input.chainId, raw, tailChanges); applied += 1; }
      if (prefetchedPending) {
        for (let i = 0; i < prefetchedPending.missingIds.length; i += BULK_CHUNK) {
          await tx.delete(poolPendingSwaps).where(and(
            eq(poolPendingSwaps.chainId, input.chainId),
            inArray(poolPendingSwaps.rawId, prefetchedPending.missingIds.slice(i, i + BULK_CHUNK)),
          ));
        }
        applied += prefetchedPending.missingIds.length;
        if (prefetchedPending.rawRows.length > 0) {
          const outcome = await applySwapBatch(tx, input.chainId, prefetchedPending.rawRows);
          applied += outcome.applied;
        }
      }
    } else {
      for (const raw of onDemandInitializes) await applyInitialize(tx, input.chainId, raw, tailChanges);
      const outcome = await applySwapBatch(tx, input.chainId, page.rows, tailChanges);
      applied += outcome.applied;
      pending += outcome.pending;
    }
    await tx.update(poolSyncCursors).set({ ...nextPosition, processedWatermark }).where(and(
      eq(poolSyncCursors.chainId, input.chainId), eq(poolSyncCursors.stream, input.stream), eq(poolSyncCursors.lane, input.lane)));
    await notifyChanged(tx, changes);
  });
  return { applied, pending, cursor: nextPosition, processedWatermark };
}

/** Compare only the provisional window, deleting stale pool rows/swaps and rewinding affected cursors. */
export async function repairPoolWindow(envioPool: EnvioReadSource, appDb: Database, input: PoolRepairInput): Promise<PoolRepairReport> {
  const tables = { ...DEFAULT_POOL_TABLES, ...input.tables };
  const start = input.fence > input.depth ? input.fence - input.depth : 0n;
  const [initializeKeys, swapKeys] = await Promise.all([
    readRawWindowKeys(envioPool, tables.initialize, input.chainId, start, input.fence),
    readRawWindowKeys(envioPool, tables.swap, input.chainId, start, input.fence),
  ]);
  const canonical = (keys: { txHash: string; logIndex: number; blockHash: string }[]) =>
    new Map(keys.map((key) => [`${key.txHash}:${key.logIndex}`, key.blockHash]));
  const initMap = canonical(initializeKeys);
  const swapMap = canonical(swapKeys);
  let removedPools = 0;
  let removedSwaps = 0;
  await appDb.transaction(async (tx) => {
    // Only exempt live fast-lane swaps above input.fence; Envio-written rollback swaps above fence MUST still be cleaned up.
    const existingSwaps = await tx.select().from(poolTrades).where(and(eq(poolTrades.chainId, input.chainId),
      eq(poolTrades.protocol, 'uniswap_v4'),
      gte(poolTrades.blockNumber, start),
      or(
        lte(poolTrades.blockNumber, input.fence),
        sql`NOT EXISTS (SELECT 1 FROM fast_lane_rows f WHERE f.chain_id = ${poolTrades.chainId} AND f.tx_hash = ${poolTrades.txHash} AND f.log_index = ${poolTrades.logIndex})`,
      )));
    for (const row of existingSwaps) {
      if (swapMap.get(`${row.txHash}:${row.logIndex}`) === row.blockHash) continue;
      await tx.delete(poolTrades).where(and(eq(poolTrades.chainId, row.chainId), eq(poolTrades.txHash, row.txHash),
        eq(poolTrades.logIndex, row.logIndex)));
      removedSwaps += 1;
    }
    // Fast-lane never writes pool_catalog, so every pool_catalog row at or above `start` (including above `fence` after an Envio rollback) is checked.
    const existingPools = await tx.select().from(poolCatalog).where(and(eq(poolCatalog.chainId, input.chainId),
      eq(poolCatalog.protocol, 'uniswap_v4'),
      gte(poolCatalog.blockNumber, start)));
    for (const row of existingPools) {
      if (initMap.get(`${row.txHash}:${row.logIndex}`) === row.blockHash) continue;
      await tx.delete(poolCatalog).where(and(eq(poolCatalog.chainId, row.chainId),
        eq(poolCatalog.protocol, row.protocol), eq(poolCatalog.poolId, row.poolId)));
      removedPools += 1;
    }
    const rewindWatermark = start > 0n ? start - 1n : 0n;
    for (const stream of ['initialize', 'swap'] as const) {
      for (const lane of ['tail', 'history'] as const) {
        const cursor = await claimCursor(tx, { chainId: input.chainId, stream, lane });
        const stale = stream === 'initialize' ? removedPools > 0 : removedSwaps > 0 || removedPools > 0;
        const pastStart = cursor.blockNumber > start || (cursor.processedWatermark ?? 0n) > rewindWatermark;
        if ((stale || cursor.blockNumber > input.fence || (cursor.processedWatermark ?? 0n) > input.fence) && pastStart) {
          await tx.update(poolSyncCursors).set({ blockNumber: start, logIndex: -1, rawId: '', processedWatermark: rewindWatermark })
            .where(and(eq(poolSyncCursors.chainId, input.chainId), eq(poolSyncCursors.stream, stream), eq(poolSyncCursors.lane, lane)));
        }
      }
    }
  });
  return { removedPools, removedSwaps };
}
