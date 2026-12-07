import { notifyChanged, type ChangeNotification } from '../envioSync/notifyChanges.js';
import { and, asc, eq, gte, inArray, isNotNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Database, DbOrTx } from '../db/client.js';
import { poolCatalog, poolMembers, poolPendingSwaps, poolSourceAudits, poolSyncCursors, poolTrades } from '../db/schema.js';
import { readRawPage, readRawRowsByFieldValues, readRawRowsByIds, readRawWindowKeys, type RawPage } from '../envioSync/incrementalPage.js';
import { historyStartBlockFromEnv, indexedFromBlockFromEnv } from '../envioSync/envioDb.js';
import { isEnvioGraphqlClient, type EnvioReadSource } from '../envioSync/envioGraphql.js';
import type { CursorPosition } from '../envioSync/incrementalCursor.js';
import { getAdditionalPoolSource, verifyV2PairCreated, verifyV3PoolCreated,
  type AdditionalPoolProtocol } from './sourceRegistry.js';

export type AdditionalPoolStream = 'v3_created' | 'v3_swap' | 'v2_created' | 'v2_swap';
export const DEFAULT_ADDITIONAL_POOL_TABLES = {
  v3_created: 'envio."RawV3PoolCreated"', v3_swap: 'envio."RawV3Swap"',
  v2_created: 'envio."RawV2PairCreated"', v2_swap: 'envio."RawV2Swap"',
  v2_sync: 'envio."RawV2Sync"',
};
type Tables = typeof DEFAULT_ADDITIONAL_POOL_TABLES;
export interface AdditionalPoolSyncInput { chainId: number; stream: AdditionalPoolStream; lane: 'tail' | 'history';
  fence: bigint; limit: number; tables?: Partial<Tables>; prefetchedPage?: RawPage }
export interface AdditionalPoolSyncResult { applied: number; pending: number; cursor: CursorPosition; processedWatermark: bigint }
function protocol(stream: AdditionalPoolStream): AdditionalPoolProtocol { return stream.startsWith('v3') ? 'uniswap_v3' : 'uniswap_v2'; }
function position(row: typeof poolSyncCursors.$inferSelect): CursorPosition {
  return { blockNumber: row.blockNumber, logIndex: row.logIndex, rawId: row.rawId };
}
async function claimCursor(db: DbOrTx, input: Pick<AdditionalPoolSyncInput, 'chainId' | 'stream' | 'lane'>) {
  await db.insert(poolSyncCursors).values(input).onConflictDoNothing();
  const [row] = await db.select().from(poolSyncCursors).where(and(eq(poolSyncCursors.chainId, input.chainId),
    eq(poolSyncCursors.stream, input.stream), eq(poolSyncCursors.lane, input.lane)));
  if (!row) throw new Error('Additional pool cursor unavailable');
  return row;
}
function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error('Negative reserve ratio');
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  while (true) { const next = (x + value / x) >> 1n; if (next >= x) return x; x = next; }
}
export function v2SqrtPriceX96(reserve0: bigint, reserve1: bigint): bigint | null {
  if (reserve0 <= 0n || reserve1 <= 0n) return null;
  return integerSqrt((reserve1 << 192n) / reserve0);
}
const SAFE_TABLE = /^(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")\.(?:[A-Za-z_][A-Za-z0-9_]*|"[A-Za-z_][A-Za-z0-9_]*")$/;
const BULK_CHUNK = 500;
const SYNC_BATCH_CHUNK = 2_000;

interface V2SyncPoint { logIndex: number; reserve0: bigint; reserve1: bigint }

/** Batch-loads every RawV2Sync row matching the page's distinct (pairAddress, txHash) pairs in 1 query per 2,000 keys instead of N+1 WAN queries. */
async function readV2SyncsBatch(
  envioPool: EnvioReadSource,
  table: string,
  chainId: number,
  rows: readonly Record<string, unknown>[],
): Promise<Map<string, V2SyncPoint[]>> {
  const syncMap = new Map<string, V2SyncPoint[]>();
  if (rows.length === 0) return syncMap;
  const uniqueKeys = [...new Map(
    rows.map((raw) => {
      const pairAddress = String(raw.pairAddress).toLowerCase();
      const txHash = String(raw.txHash);
      return [`${pairAddress}:${txHash.toLowerCase()}`, { pairAddress, txHash }] as const;
    }),
  ).values()];
  if (isEnvioGraphqlClient(envioPool)) {
    return envioPool.readV2SyncsBatch(table, chainId, uniqueKeys);
  }
  if (!SAFE_TABLE.test(table)) throw new Error('Unsafe V2 Sync table');
  for (let i = 0; i < uniqueKeys.length; i += SYNC_BATCH_CHUNK) {
    const chunk = uniqueKeys.slice(i, i + SYNC_BATCH_CHUNK);
    const result = await envioPool.query(
      `SELECT r."pairAddress", r."txHash", r."logIndex", r."reserve0", r."reserve1"
       FROM ${table} r
       JOIN unnest($2::text[], $3::text[]) AS k(pair_address, tx_hash)
         ON r."pairAddress" = k.pair_address AND r."txHash" = k.tx_hash
       WHERE r."chainId" = $1
       ORDER BY r."logIndex" ASC`,
      [chainId, chunk.map((k) => k.pairAddress), chunk.map((k) => k.txHash)],
    );
    for (const row of result.rows as { pairAddress: string; txHash: string; logIndex: number; reserve0: string; reserve1: string }[]) {
      const key = `${String(row.pairAddress).toLowerCase()}:${String(row.txHash).toLowerCase()}`;
      const list = syncMap.get(key) ?? [];
      list.push({ logIndex: Number(row.logIndex), reserve0: BigInt(row.reserve0), reserve1: BigInt(row.reserve1) });
      syncMap.set(key, list);
    }
  }
  return syncMap;
}

function resolveV2SyncPrice(syncMap: Map<string, V2SyncPoint[]>, raw: Record<string, unknown>): bigint | null {
  const key = `${String(raw.pairAddress).toLowerCase()}:${String(raw.txHash).toLowerCase()}`;
  const list = syncMap.get(key);
  if (!list || list.length === 0) return null;
  const swapLogIndex = Number(raw.logIndex);
  // `list` is sorted ascending by logIndex; pick the highest Sync strictly before this Swap.
  let matched: V2SyncPoint | null = null;
  for (const point of list) {
    if (point.logIndex < swapLogIndex) matched = point;
    else break;
  }
  return matched ? v2SqrtPriceX96(matched.reserve0, matched.reserve1) : null;
}

async function applyCreated(
  tx: DbOrTx, chainId: number, raw: Record<string, unknown>, source: AdditionalPoolProtocol, changes?: ChangeNotification[],
): Promise<void> {
  const candidate = { chainId, factoryAddress: String(raw.factoryAddress), token0: String(raw.token0),
    token1: String(raw.token1), poolAddress: raw.poolAddress === undefined ? undefined : String(raw.poolAddress),
    pairAddress: raw.pairAddress === undefined ? undefined : String(raw.pairAddress),
    fee: raw.fee === undefined ? undefined : Number(raw.fee),
    tickSpacing: raw.tickSpacing === undefined ? undefined : Number(raw.tickSpacing),
    blockNumber: BigInt(String(raw.blockNumber)), blockHash: String(raw.blockHash),
    txHash: String(raw.txHash), logIndex: Number(raw.logIndex) };
  const verified = source === 'uniswap_v3' ? verifyV3PoolCreated(candidate) : verifyV2PairCreated(candidate);
  if (!verified) throw new Error(`Invalid ${source} factory event ${String(raw.id)}`);
  const rows = await tx.insert(poolCatalog).values({ ...verified, coverageStatus: 'incomplete' }).onConflictDoUpdate({
    target: [poolCatalog.chainId, poolCatalog.protocol, poolCatalog.poolId],
    set: {
      blockNumber: verified.blockNumber,
      blockHash: verified.blockHash,
      txHash: verified.txHash,
      logIndex: verified.logIndex,
      coverageStatus: sql`CASE WHEN ${poolCatalog.blockHash} IS DISTINCT FROM ${verified.blockHash}
        OR ${poolCatalog.blockNumber} IS DISTINCT FROM ${verified.blockNumber}
        OR ${poolCatalog.txHash} IS DISTINCT FROM ${verified.txHash}
        OR ${poolCatalog.logIndex} IS DISTINCT FROM ${verified.logIndex}
        THEN 'incomplete' ELSE ${poolCatalog.coverageStatus} END`,
    },
    setWhere: lte(poolCatalog.blockNumber, verified.blockNumber),
  }).returning({ inserted: sql<boolean>`xmax = 0` });
  await tx.insert(poolMembers).values([verified.currency0, verified.currency1].map((tokenAddress) => ({
    chainId, protocol: source, poolId: verified.poolId, tokenAddress,
  }))).onConflictDoNothing();
  if (rows[0]?.inserted === true && changes) {
    const rawTs = raw.timestamp !== undefined && raw.timestamp !== null ? Number(raw.timestamp) : undefined;
    changes.push({
      kind: 'pool.changed', chainId, poolId: verified.poolId, poolTokens: [verified.currency0, verified.currency1],
      ...(rawTs !== undefined && Number.isSafeInteger(rawTs) && rawTs > 0 ? { blockTimestamp: rawTs } : {}),
    });
  }
}

async function applySwapBatch(
  envioPool: EnvioReadSource,
  tx: DbOrTx,
  chainId: number,
  rows: readonly Record<string, unknown>[],
  source: AdditionalPoolProtocol,
  tables: Tables,
  changes?: ChangeNotification[],
  prefetchedV2SyncMap?: Map<string, V2SyncPoint[]>,
): Promise<{ applied: number; pending: number }> {
  if (rows.length === 0) return { applied: 0, pending: 0 };
  const poolIdOf = (raw: Record<string, unknown>) => String(source === 'uniswap_v3' ? raw.poolAddress : raw.pairAddress).toLowerCase();
  const distinctPoolIds = [...new Set(rows.map(poolIdOf))];
  const catalogById = new Map<string, { fee: number; currency0: string; currency1: string }>();
  for (let i = 0; i < distinctPoolIds.length; i += BULK_CHUNK) {
    const found = await tx.select({
      poolId: poolCatalog.poolId,
      fee: poolCatalog.fee,
      currency0: poolCatalog.currency0,
      currency1: poolCatalog.currency1,
    }).from(poolCatalog).where(and(
      eq(poolCatalog.chainId, chainId),
      eq(poolCatalog.protocol, source),
      inArray(poolCatalog.poolId, distinctPoolIds.slice(i, i + BULK_CHUNK)),
    ));
    for (const row of found) catalogById.set(row.poolId, { fee: row.fee, currency0: row.currency0, currency1: row.currency1 });
  }

  // Only fetch V2 Sync events for swaps whose pool is already verified in pool_catalog (unless prefetched outside tx).
  const v2SyncMap = source === 'uniswap_v2'
    ? (prefetchedV2SyncMap ?? await readV2SyncsBatch(
      envioPool,
      tables.v2_sync,
      chainId,
      rows.filter((raw) => catalogById.has(poolIdOf(raw))),
    ))
    : null;

  const tradesToInsert: (typeof poolTrades.$inferInsert)[] = [];
  const metaByKey = new Map<string, { poolId: string; poolTokens: readonly [string, string]; blockTimestamp: number }>();
  const pendingToInsert: (typeof poolPendingSwaps.$inferInsert)[] = [];
  const resolvedRawIds: string[] = [];
  let applied = 0;
  let pending = 0;

  for (const raw of rows) {
    const rawId = String(raw.id);
    const poolId = poolIdOf(raw);
    const catalog = catalogById.get(poolId);
    if (!catalog) {
      pendingToInsert.push({ chainId, protocol: source, rawId, poolId, blockNumber: BigInt(String(raw.blockNumber)) });
      pending += 1;
      continue;
    }
    const amount0 = source === 'uniswap_v3' ? BigInt(String(raw.amount0))
      : BigInt(String(raw.amount0In)) - BigInt(String(raw.amount0Out));
    const amount1 = source === 'uniswap_v3' ? BigInt(String(raw.amount1))
      : BigInt(String(raw.amount1In)) - BigInt(String(raw.amount1Out));
    if (amount0 === 0n || amount1 === 0n || amount0 * amount1 >= 0n) {
      // Flash swaps and zero-side events cannot be valued with the two-sided trade model: skip cleanly
      // instead of parking permanently in pool_pending_swaps (which would starve retries and wedge coverage).
      resolvedRawIds.push(rawId);
      applied += 1;
      continue;
    }
    const sqrtPriceX96 = source === 'uniswap_v3'
      ? BigInt(String(raw.sqrtPriceX96))
      : resolveV2SyncPrice(v2SyncMap!, raw);
    if (sqrtPriceX96 === null || sqrtPriceX96 <= 0n) {
      pendingToInsert.push({ chainId, protocol: source, rawId, poolId, blockNumber: BigInt(String(raw.blockNumber)) });
      pending += 1;
      continue;
    }
    const txHash = String(raw.txHash).toLowerCase();
    const logIndex = Number(raw.logIndex);
    const timestamp = Number(raw.timestamp);
    tradesToInsert.push({
      chainId, protocol: source, poolId,
      blockNumber: BigInt(String(raw.blockNumber)), blockHash: String(raw.blockHash).toLowerCase(),
      txHash, logIndex, timestamp,
      amount0Raw: amount0.toString(), amount1Raw: amount1.toString(), sqrtPriceX96: sqrtPriceX96.toString(),
      traderAddress: String(raw.txFrom).toLowerCase(), senderAddress: String(raw.sender).toLowerCase(), fee: catalog.fee,
    });
    if (changes) {
      metaByKey.set(`${txHash}:${logIndex}`, { poolId, poolTokens: [catalog.currency0, catalog.currency1], blockTimestamp: timestamp });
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
      .where(and(eq(poolPendingSwaps.chainId, chainId), eq(poolPendingSwaps.protocol, source))).limit(1);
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
  v2SyncMap?: Map<string, V2SyncPoint[]>;
}

/**
 * Selects only resolvable pending swaps (pool already in `pool_catalog` OR created in this page)
 * and batch-fetches raw swap rows + V2 Sync reserves from Envio BEFORE opening the app-DB transaction.
 */
async function prefetchPendingSwaps(
  envioPool: EnvioReadSource,
  appDb: Database,
  chainId: number,
  source: AdditionalPoolProtocol,
  tables: Tables,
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
      eq(poolPendingSwaps.protocol, source),
      poolCondition,
    ))
    .orderBy(asc(poolPendingSwaps.blockNumber), asc(poolPendingSwaps.rawId))
    .limit(limit);
  if (pending.length === 0) return { rawRows: [], missingIds: [] };
  const ids = pending.map((row) => row.rawId);
  const swapTable = tables[source === 'uniswap_v3' ? 'v3_swap' : 'v2_swap'];
  const rawById = await readRawRowsByIds(envioPool, swapTable, ids);
  const rawRows: Record<string, unknown>[] = [];
  const missingIds: string[] = [];
  for (const id of ids) {
    const raw = rawById.get(id);
    if (raw) rawRows.push(raw);
    else missingIds.push(id);
  }
  const v2SyncMap = source === 'uniswap_v2' && rawRows.length > 0
    ? await readV2SyncsBatch(envioPool, tables.v2_sync, chainId, rawRows)
    : undefined;
  return { rawRows, missingIds, v2SyncMap };
}

/** Bounded keyset ingestion with transactional cursor; V3/V2 rows stay hidden until parity certification. */
/** True when any V3/V2 pool sync cursor sits ahead of Envio's current processed fence (reorg rollback). */
export async function detectAdditionalPoolRollback(
  appDb: Database,
  chainId: number,
  fence: bigint,
  lanes?: readonly ('tail' | 'history')[],
): Promise<boolean> {
  const cursors = await appDb.select().from(poolSyncCursors).where(and(
    eq(poolSyncCursors.chainId, chainId),
    inArray(poolSyncCursors.stream, ['v3_created', 'v3_swap', 'v2_created', 'v2_swap']),
    ...(lanes?.length ? [inArray(poolSyncCursors.lane, [...lanes])] : []),
  ));
  return cursors.some((row) => row.blockNumber > fence || (row.processedWatermark ?? 0n) > fence);
}

/** Compute the next starting cursor for a V3/V2 pool stream/lane (used for GraphQL batch prefetching). */
export async function resolveAdditionalPoolCursorState(
  appDb: Database,
  input: Pick<AdditionalPoolSyncInput, 'chainId' | 'stream' | 'lane' | 'fence'>,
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
    throw new Error(`Additional pool cursor (${input.stream}/${input.lane}) at block ${after.blockNumber} exceeds fence ${input.fence}; run repairV3V2PoolWindow first`);
  }
  return { after, processedWatermark: cursor.processedWatermark, beforeHistoryStart };
}

export async function syncV3V2PoolPage(envioPool: EnvioReadSource, appDb: Database,
  input: AdditionalPoolSyncInput): Promise<AdditionalPoolSyncResult> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10_000) throw new Error('Invalid pool page limit');
  const tables = { ...DEFAULT_ADDITIONAL_POOL_TABLES, ...input.tables };
  const { after, processedWatermark: existingWatermark, beforeHistoryStart } = await resolveAdditionalPoolCursorState(appDb, input);
  if (beforeHistoryStart) {
    return { applied: 0, pending: 0, cursor: after, processedWatermark: existingWatermark ?? input.fence };
  }
  if (existingWatermark !== null && existingWatermark >= input.fence) {
    return { applied: 0, pending: 0, cursor: after, processedWatermark: existingWatermark };
  }
  const page = input.prefetchedPage ?? await readRawPage(envioPool, { table: tables[input.stream], chainId: input.chainId,
    after, fence: input.fence, limit: input.limit });
  const source = protocol(input.stream);
  let onDemandCreated: Record<string, unknown>[] = [];
  if (!input.stream.endsWith('created') && page.rows.length > 0 && historyStartBlockFromEnv() !== null && indexedFromBlockFromEnv() === null) {
    const poolField = source === 'uniswap_v3' ? 'poolAddress' : 'pairAddress';
    const distinctIds = [...new Set(page.rows.map((raw) => String(raw[poolField]).toLowerCase()))];
    const known = new Set<string>();
    for (let i = 0; i < distinctIds.length; i += BULK_CHUNK) {
      const found = await appDb.select({ poolId: poolCatalog.poolId }).from(poolCatalog).where(and(
        eq(poolCatalog.chainId, input.chainId), eq(poolCatalog.protocol, source),
        inArray(poolCatalog.poolId, distinctIds.slice(i, i + BULK_CHUNK)),
      ));
      for (const row of found) known.add(row.poolId);
    }
    const missing = distinctIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      onDemandCreated = await readRawRowsByFieldValues(
        envioPool,
        tables[source === 'uniswap_v3' ? 'v3_created' : 'v2_created'],
        input.chainId,
        poolField,
        missing,
      );
    }
  }
  // Prefetch pending swaps + V2 Sync reserves from Envio BEFORE opening the app-DB transaction so WAN RTT never holds DB locks.
  const prefetchedPending = input.stream.endsWith('created')
    ? await prefetchPendingSwaps(
      envioPool,
      appDb,
      input.chainId,
      source,
      tables,
      [...new Set(page.rows.map((raw) => String(source === 'uniswap_v3' ? raw.poolAddress : raw.pairAddress).toLowerCase()))],
      input.limit,
    )
    : null;
  const prefetchedV2SyncMap = input.stream === 'v2_swap' && page.rows.length > 0
    ? await readV2SyncsBatch(envioPool, tables.v2_sync, input.chainId, page.rows)
    : undefined;
  let applied = 0;
  let pending = 0;
  const nextPosition = page.lastPosition ?? after;
  const processedWatermark = page.confirmedBlock !== undefined
    ? page.confirmedBlock
    : (page.rows.length === input.limit && page.lastPosition
      ? (page.lastPosition.blockNumber > 0n ? page.lastPosition.blockNumber - 1n : 0n) : input.fence);
  // Only the tail lane announces swaps (see syncV4Pools).
  const changes: ChangeNotification[] = [];
  await appDb.transaction(async (tx) => {
    const tailChanges = input.lane === 'tail' ? changes : undefined;
    if (input.stream.endsWith('created')) {
      for (const raw of page.rows) { await applyCreated(tx, input.chainId, raw, source, tailChanges); applied += 1; }
      if (prefetchedPending) {
        for (let i = 0; i < prefetchedPending.missingIds.length; i += BULK_CHUNK) {
          await tx.delete(poolPendingSwaps).where(and(
            eq(poolPendingSwaps.chainId, input.chainId),
            inArray(poolPendingSwaps.rawId, prefetchedPending.missingIds.slice(i, i + BULK_CHUNK)),
          ));
        }
        if (prefetchedPending.rawRows.length > 0) {
          const outcome = await applySwapBatch(
            envioPool,
            tx,
            input.chainId,
            prefetchedPending.rawRows,
            source,
            tables,
            undefined,
            prefetchedPending.v2SyncMap,
          );
          applied += outcome.applied;
        }
      }
    } else {
      for (const raw of onDemandCreated) await applyCreated(tx, input.chainId, raw, source, tailChanges);
      const outcome = await applySwapBatch(
        envioPool,
        tx,
        input.chainId,
        page.rows,
        source,
        tables,
        tailChanges,
        prefetchedV2SyncMap,
      );
      applied += outcome.applied;
      pending += outcome.pending;
    }
    await tx.update(poolSyncCursors).set({ ...nextPosition, processedWatermark }).where(and(
      eq(poolSyncCursors.chainId, input.chainId), eq(poolSyncCursors.stream, input.stream), eq(poolSyncCursors.lane, input.lane)));
    await notifyChanged(tx, changes);
  });
  return { applied, pending, cursor: nextPosition, processedWatermark };
}

export async function updateAdditionalPoolCoverage(appDb: Database, chainId: number, fence: bigint): Promise<void> {
  const safeFence = fence > 500n ? fence - 500n : 0n;
  const cursors = await appDb.select().from(poolSyncCursors).where(and(eq(poolSyncCursors.chainId, chainId),
    eq(poolSyncCursors.lane, 'history')));
  for (const source of ['uniswap_v3', 'uniswap_v2'] as const) {
    const prefix = source === 'uniswap_v3' ? 'v3' : 'v2';
    const complete = (['created', 'swap'] as const).every((suffix) => cursors.some((row) =>
      row.stream === `${prefix}_${suffix}` && (row.processedWatermark ?? -1n) >= safeFence));
    const [audit] = await appDb.select().from(poolSourceAudits).where(and(eq(poolSourceAudits.chainId, chainId),
      eq(poolSourceAudits.protocol, source)));
    const pending = await appDb.select({ rawId: poolPendingSwaps.rawId }).from(poolPendingSwaps).where(and(
      eq(poolPendingSwaps.chainId, chainId), eq(poolPendingSwaps.protocol, source),
      lte(poolPendingSwaps.blockNumber, safeFence))).limit(1);
    const status = complete && pending.length === 0 && audit?.status === 'complete'
      ? 'caught_up' : 'incomplete';
    await appDb.update(poolCatalog).set({ coverageStatus: status }).where(and(eq(poolCatalog.chainId, chainId),
      eq(poolCatalog.protocol, source), lte(poolCatalog.blockNumber, safeFence), ne(poolCatalog.coverageStatus, status)));
  }
}

/** Compare canonical raw keys in the provisional window before changing only this source's rows. */
export async function repairV3V2PoolWindow(envioPool: EnvioReadSource, appDb: Database, input: {
  chainId: number; source: AdditionalPoolProtocol; fence: bigint; depth?: bigint; tables?: Partial<Tables>;
}): Promise<{ removedPools: number; removedSwaps: number }> {
  const tables = { ...DEFAULT_ADDITIONAL_POOL_TABLES, ...input.tables };
  const start = input.fence > (input.depth ?? 500n) ? input.fence - (input.depth ?? 500n) : 0n;
  const prefix = input.source === 'uniswap_v3' ? 'v3' : 'v2';
  const [created, swaps] = await Promise.all([
    readRawWindowKeys(envioPool, tables[`${prefix}_created`], input.chainId, start, input.fence),
    readRawWindowKeys(envioPool, tables[`${prefix}_swap`], input.chainId, start, input.fence),
  ]);
  const canonical = (rows: typeof created) => new Map(rows.map((row) => [`${row.txHash}:${row.logIndex}`, row.blockHash]));
  const creationKeys = canonical(created);
  const swapKeys = canonical(swaps);
  let removedPools = 0;
  let removedSwaps = 0;
  await appDb.transaction(async (tx) => {
    // Only exempt live fast-lane swaps above input.fence; Envio-written rollback swaps above fence MUST still be cleaned up.
    const existingSwaps = await tx.select().from(poolTrades).where(and(eq(poolTrades.chainId, input.chainId),
      eq(poolTrades.protocol, input.source), gte(poolTrades.blockNumber, start),
      or(
        lte(poolTrades.blockNumber, input.fence),
        sql`NOT EXISTS (SELECT 1 FROM fast_lane_rows f WHERE f.chain_id = ${poolTrades.chainId} AND f.tx_hash = ${poolTrades.txHash} AND f.log_index = ${poolTrades.logIndex})`,
      )));
    for (const row of existingSwaps) {
      if (swapKeys.get(`${row.txHash}:${row.logIndex}`) === row.blockHash) continue;
      await tx.delete(poolTrades).where(and(eq(poolTrades.chainId, row.chainId), eq(poolTrades.txHash, row.txHash),
        eq(poolTrades.logIndex, row.logIndex)));
      removedSwaps += 1;
    }
    // Fast-lane never writes pool_catalog, so check every pool_catalog row at or above `start` (including above `fence` after an Envio rollback).
    const existingPools = await tx.select().from(poolCatalog).where(and(eq(poolCatalog.chainId, input.chainId),
      eq(poolCatalog.protocol, input.source), gte(poolCatalog.blockNumber, start)));
    for (const row of existingPools) {
      if (creationKeys.get(`${row.txHash}:${row.logIndex}`) === row.blockHash) continue;
      await tx.delete(poolCatalog).where(and(eq(poolCatalog.chainId, row.chainId), eq(poolCatalog.protocol, row.protocol),
        eq(poolCatalog.poolId, row.poolId)));
      removedPools += 1;
    }
    const rewindWatermark = start > 0n ? start - 1n : 0n;
    for (const stream of [`${prefix}_created`, `${prefix}_swap`] as AdditionalPoolStream[]) {
      for (const lane of ['tail', 'history'] as const) {
        const cursor = await claimCursor(tx, { chainId: input.chainId, stream, lane });
        const stale = stream.endsWith('created') ? removedPools > 0 : removedPools > 0 || removedSwaps > 0;
        const pastStart = cursor.blockNumber > start || (cursor.processedWatermark ?? 0n) > rewindWatermark;
        if ((stale || cursor.blockNumber > input.fence || (cursor.processedWatermark ?? 0n) > input.fence) && pastStart) {
          await tx.update(poolSyncCursors).set({
            blockNumber: start, logIndex: -1, rawId: '', processedWatermark: rewindWatermark,
          }).where(and(
            eq(poolSyncCursors.chainId, input.chainId),
            eq(poolSyncCursors.stream, stream),
            eq(poolSyncCursors.lane, lane),
          ));
        }
      }
    }
  });
  return { removedPools, removedSwaps };
}

export async function ensureAdditionalPoolSourceAudit(appDb: Database, chainId: number): Promise<void> {
  for (const source of ['uniswap_v3', 'uniswap_v2'] as const) {
    const config = getAdditionalPoolSource(chainId, source);
    if (!config) continue;
    await appDb.insert(poolSourceAudits).values({ chainId, protocol: source,
      factoryAddress: config.factory,
      deploymentBlock: config.deploymentBlock, status: 'pending' }).onConflictDoNothing();
  }
}
