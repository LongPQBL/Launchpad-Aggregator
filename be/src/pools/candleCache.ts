import type { Pool, PoolClient } from 'pg';
import type { UsdPriceClient } from '../market/usdPricing.js';
import { rebuildPoolVolume } from '../charts/volumeRollup.js';
import { poolPriceInQuote } from './valuation.js';
import { assetDecimals, readIndexedFromTimestamp, type PoolKey } from './stats.js';

export const POOL_CANDLE_INTERVALS = [60, 300, 900, 3600, 14400, 86400] as const;

interface DirtyKey { chainId: number; protocol: string; poolId: string; bucketStart: number }
interface CandleKey extends DirtyKey { intervalSeconds: number }

function affected(dirty: readonly DirtyKey[]): CandleKey[] {
  const keys = new Map<string, CandleKey>();
  for (const row of dirty) for (const intervalSeconds of POOL_CANDLE_INTERVALS) {
    const bucketStart = Math.floor(row.bucketStart / intervalSeconds) * intervalSeconds;
    const key = { ...row, intervalSeconds, bucketStart };
    keys.set(`${row.chainId}:${row.protocol}:${row.poolId}:${intervalSeconds}:${bucketStart}`, key);
  }
  // Canonical ascending order guarantees deterministic row lock acquisition if multiple workers overlap coarse buckets.
  return [...keys.values()].sort((a, b) =>
    a.chainId - b.chainId
    || a.protocol.localeCompare(b.protocol)
    || a.poolId.localeCompare(b.poolId)
    || a.intervalSeconds - b.intervalSeconds
    || a.bucketStart - b.bucketStart);
}

async function rebuild(client: PoolClient, key: CandleKey): Promise<void> {
  const params = [key.chainId, key.protocol, key.poolId, key.intervalSeconds, key.bucketStart];
  const result = await client.query(`SELECT sqrt_price_x96 FROM pool_trades
    WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3 AND timestamp >= $5 AND timestamp < $5 + $4
    ORDER BY block_number, log_index, tx_hash`, params);
  const prices = result.rows.map((row) => BigInt(String(row.sqrt_price_x96))) as bigint[];
  if (prices.length === 0) {
    await client.query(`DELETE FROM pool_candles WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3
      AND interval_seconds=$4 AND bucket_start=$5`, params);
    return;
  }
  let high = prices[0]!;
  let low = prices[0]!;
  for (const price of prices) {
    if (price > high) high = price;
    if (price < low) low = price;
  }
  await client.query(`INSERT INTO pool_candles (chain_id,protocol,pool_id,interval_seconds,bucket_start,
    open_sqrt_price_x96,high_sqrt_price_x96,low_sqrt_price_x96,close_sqrt_price_x96,trade_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (chain_id,protocol,pool_id,interval_seconds,bucket_start) DO UPDATE SET
      open_sqrt_price_x96=EXCLUDED.open_sqrt_price_x96,
      high_sqrt_price_x96=EXCLUDED.high_sqrt_price_x96,
      low_sqrt_price_x96=EXCLUDED.low_sqrt_price_x96,
      close_sqrt_price_x96=EXCLUDED.close_sqrt_price_x96,
      trade_count=EXCLUDED.trade_count`,
  [...params, prices[0]!.toString(), high.toString(), low.toString(), prices.at(-1)!.toString(), prices.length]);
}

/** Rebuild at most `limit` dirty minute buckets and all containing intervals atomically. */
export async function refreshDirtyPoolCandles(pool: Pool, limit = 100): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid pool candle limit');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Process newest dirty buckets first (matching market/candleCache.ts) so live pool charts never starve behind historical backfills.
    const claimed = await client.query(`SELECT chain_id,protocol,pool_id,bucket_start FROM pool_candle_dirty_buckets
      ORDER BY bucket_start DESC,chain_id,protocol,pool_id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
    const dirty: DirtyKey[] = claimed.rows.map((row) => ({ chainId: Number(row.chain_id),
      protocol: String(row.protocol), poolId: String(row.pool_id), bucketStart: Number(row.bucket_start) }));
    if (dirty.length === 0) {
      await client.query('COMMIT');
      return 0;
    }
    for (const key of affected(dirty)) await rebuild(client, key);
    await rebuildPoolVolume(client, dirty);
    await client.query(`DELETE FROM pool_candle_dirty_buckets d
      USING unnest($1::int[], $2::text[], $3::text[], $4::int[]) AS k(chain_id, protocol, pool_id, bucket_start)
      WHERE d.chain_id = k.chain_id AND d.protocol = k.protocol AND d.pool_id = k.pool_id AND d.bucket_start = k.bucket_start`,
    [dirty.map((r) => r.chainId), dirty.map((r) => r.protocol), dirty.map((r) => r.poolId), dirty.map((r) => r.bucketStart)]);
    // Only recent buckets are live activity (a backfill re-dirties old ones by the thousand); NOTIFY arrives once this commit makes the candles readable.
    const recentAfter = Math.floor(Date.now() / 1000) - 2 * 60 * 60;
    const pools = [...new Map(dirty.filter((row) => row.bucketStart >= recentAfter).map((row) => [`${row.chainId}:${row.protocol}:${row.poolId.toLowerCase()}`, row])).values()];
    if (pools.length > 0) {
      const catalog = await client.query(`SELECT c.chain_id, c.protocol, c.pool_id, c.currency0, c.currency1
        FROM pool_catalog c
        JOIN unnest($1::int[], $2::text[], $3::text[]) AS k(chain_id, protocol, pool_id)
          ON c.chain_id = k.chain_id AND c.protocol = k.protocol AND c.pool_id = k.pool_id`,
      [pools.map((p) => p.chainId), pools.map((p) => p.protocol), pools.map((p) => p.poolId.toLowerCase())]);
      const tokensByPool = new Map<string, string[]>();
      for (const row of catalog.rows) {
        tokensByPool.set(`${Number(row.chain_id)}:${String(row.protocol)}:${String(row.pool_id).toLowerCase()}`,
          [String(row.currency0).toLowerCase(), String(row.currency1).toLowerCase()]);
      }
      for (const row of pools) {
        const poolId = row.poolId.toLowerCase();
        const tokens = tokensByPool.get(`${row.chainId}:${row.protocol}:${poolId}`) ?? [];
        await client.query('SELECT pg_notify($1, $2)', ['launchpad_events',
          JSON.stringify({ type: 'pool.changed', chainId: row.chainId, poolId, ...(tokens.length ? { poolTokens: tokens } : {}) })]);
      }
    }
    await client.query('COMMIT');
    return dirty.length;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export interface PoolCandleResponse {
  intervalSeconds: number; bucketStart: number; open: string; high: string; low: string; close: string; tradeCount: number;
}

/** Read persisted pool-only candles, flipping high/low when the displayed side is currency1. */
export async function readPoolCandles(pool: Pool, key: PoolKey, displayedToken: string,
  intervalSeconds: number, before?: number, options: { rpcClient?: UsdPriceClient } = {},
): Promise<{ items: PoolCandleResponse[]; complete: boolean }> {
  if (!POOL_CANDLE_INTERVALS.includes(intervalSeconds as typeof POOL_CANDLE_INTERVALS[number])) throw new Error('Invalid pool candle interval');
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error('Invalid pool candle boundary');
  const result = await pool.query('SELECT currency0,currency1,coverage_status FROM pool_catalog WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3 AND verified=true',
    [key.chainId, key.protocol, key.poolId.toLowerCase()]);
  const catalog = result.rows[0] as { currency0: string; currency1: string; coverage_status: string } | undefined;
  if (!catalog) throw new Error('Pool not found');
  const displayed = displayedToken.toLowerCase();
  if (displayed !== catalog.currency0 && displayed !== catalog.currency1) throw new Error('Token is not in pool');
  const displayedIsCurrency0 = displayed === catalog.currency0;
  const dbLookup = { pool, chainId: key.chainId };
  const [decimals0, decimals1] = await Promise.all([
    assetDecimals(options.rpcClient, catalog.currency0, dbLookup), assetDecimals(options.rpcClient, catalog.currency1, dbLookup),
  ]);
  const tokenDecimals = displayedIsCurrency0 ? decimals0 : decimals1;
  const quoteDecimals = displayedIsCurrency0 ? decimals1 : decimals0;
  if (tokenDecimals === null || quoteDecimals === null) return { items: [], complete: false };
  const bound = before ?? Math.floor(Date.now() / 1000) + 1;
  const candles = await pool.query(`SELECT c.bucket_start,c.open_sqrt_price_x96,c.high_sqrt_price_x96,
    c.low_sqrt_price_x96,c.close_sqrt_price_x96,c.trade_count FROM pool_candles c
    WHERE c.chain_id=$1 AND c.protocol=$2 AND c.pool_id=$3 AND c.interval_seconds=$4 AND c.bucket_start < $5
      AND NOT EXISTS (SELECT 1 FROM pool_candle_dirty_buckets d WHERE d.chain_id=c.chain_id AND d.protocol=c.protocol
        AND d.pool_id=c.pool_id AND d.bucket_start >= c.bucket_start AND d.bucket_start < c.bucket_start + c.interval_seconds)
    ORDER BY c.bucket_start DESC LIMIT 500`, [key.chainId, key.protocol, key.poolId.toLowerCase(), intervalSeconds, bound]);
  const dirtyStarts = (await pool.query(`SELECT bucket_start FROM (
    SELECT DISTINCT (bucket_start / $4::bigint) * $4::bigint AS bucket_start
    FROM pool_candle_dirty_buckets WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3
      AND bucket_start >= $5 AND bucket_start < $6
  ) dirty ORDER BY bucket_start DESC LIMIT 20`, [key.chainId, key.protocol, key.poolId.toLowerCase(), intervalSeconds,
    Math.max(0, bound - 500 * intervalSeconds), bound])).rows.map((row) => Number(row.bucket_start));
  const liveTrades = dirtyStarts.length === 0 ? [] : (await pool.query(`SELECT b.bucket_start, t.sqrt_price_x96
    FROM unnest($4::bigint[]) AS b(bucket_start)
    JOIN pool_trades t ON t.chain_id=$1 AND t.protocol=$2 AND t.pool_id=$3
      AND t.timestamp >= b.bucket_start AND t.timestamp < b.bucket_start + $5
    ORDER BY b.bucket_start DESC, t.block_number, t.log_index, t.tx_hash`,
  [key.chainId, key.protocol, key.poolId.toLowerCase(), dirtyStarts, intervalSeconds])).rows;
  const liveByBucket = new Map<number, bigint[]>();
  for (const row of liveTrades) {
    const bucket = Number(row.bucket_start);
    const prices = liveByBucket.get(bucket) ?? [];
    prices.push(BigInt(String(row.sqrt_price_x96)));
    liveByBucket.set(bucket, prices);
  }
  const rows = candles.rows;
  for (const [bucketStart, prices] of liveByBucket) rows.push({ bucket_start: bucketStart,
    open_sqrt_price_x96: prices[0]!.toString(), high_sqrt_price_x96: prices.reduce((a, b) => a > b ? a : b).toString(),
    low_sqrt_price_x96: prices.reduce((a, b) => a < b ? a : b).toString(), close_sqrt_price_x96: prices.at(-1)!.toString(), trade_count: prices.length });
  const items: PoolCandleResponse[] = [];
  for (const row of rows.sort((a, b) => Number(b.bucket_start) - Number(a.bucket_start)).slice(0, 500)) {
    const price = (field: string) => poolPriceInQuote(BigInt(String(row[field])), tokenDecimals, quoteDecimals, displayedIsCurrency0);
    const open = price('open_sqrt_price_x96');
    const high = price(displayedIsCurrency0 ? 'high_sqrt_price_x96' : 'low_sqrt_price_x96');
    const low = price(displayedIsCurrency0 ? 'low_sqrt_price_x96' : 'high_sqrt_price_x96');
    const close = price('close_sqrt_price_x96');
    if (open === null || high === null || low === null || close === null) return { items: [], complete: false };
    items.push({ intervalSeconds, bucketStart: Number(row.bucket_start), open, high, low, close,
      tradeCount: Number(row.trade_count) });
  }
  const dirty = await pool.query(`SELECT 1 FROM pool_candle_dirty_buckets WHERE chain_id=$1 AND protocol=$2
    AND pool_id=$3 AND bucket_start < $4 LIMIT 1`, [key.chainId, key.protocol, key.poolId.toLowerCase(), bound]);
  return { items, complete: catalog.coverage_status === 'caught_up' && dirty.rowCount === 0 };
}

/** Daily candles cover whole UTC days; minute candles cover the two partial edge days. */
export async function readPoolHighLow(pool: Pool, key: PoolKey, displayedToken: string, asOf: number,
  options: { rpcClient?: UsdPriceClient } = {},
): Promise<{ high: string | null; low: string | null; complete: boolean }> {
  if (!Number.isSafeInteger(asOf) || asOf < 1) throw new Error('Invalid pool high/low time');
  const found = await pool.query('SELECT currency0,currency1,block_number,coverage_status FROM pool_catalog WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3 AND verified=true',
    [key.chainId, key.protocol, key.poolId.toLowerCase()]);
  const catalog = found.rows[0] as { currency0: string; currency1: string; block_number: string | number; coverage_status: string } | undefined;
  if (!catalog) throw new Error('Pool not found');
  const displayed = displayedToken.toLowerCase();
  if (displayed !== catalog.currency0 && displayed !== catalog.currency1) throw new Error('Token is not in pool');
  const isCurrency0 = displayed === catalog.currency0;
  const dbLookup = { pool, chainId: key.chainId };
  const [d0, d1] = await Promise.all([
    assetDecimals(options.rpcClient, catalog.currency0, dbLookup), assetDecimals(options.rpcClient, catalog.currency1, dbLookup),
  ]);
  const tokenDecimals = isCurrency0 ? d0 : d1;
  const quoteDecimals = isCurrency0 ? d1 : d0;
  if (tokenDecimals === null || quoteDecimals === null || catalog.coverage_status !== 'caught_up') {
    return { high: null, low: null, complete: false };
  }
  const day = 86400;
  const since = asOf - 52 * 7 * day;
  const indexedFrom = (await pool.query('SELECT indexed_from_block FROM envio_chain_progress WHERE chain_id=$1', [key.chainId])).rows[0]?.indexed_from_block;
  if (indexedFrom !== null && indexedFrom !== undefined && BigInt(String(catalog.block_number)) < BigInt(String(indexedFrom))) {
    const indexedFromTs = await readIndexedFromTimestamp(key.chainId, BigInt(String(indexedFrom)), options.rpcClient);
    if (indexedFromTs === null || since <= indexedFromTs) {
      return { high: null, low: null, complete: false };
    }
  }
  const firstFullDay = Math.ceil(since / day) * day;
  const lastFullDay = Math.floor(asOf / day) * day;
  const firstMinute = Math.floor(since / 60) * 60;
  const afterLastMinute = (Math.floor(asOf / 60) + 1) * 60;
  const params = [key.chainId, key.protocol, key.poolId.toLowerCase(), firstMinute,
    afterLastMinute, firstFullDay, lastFullDay];
  const dirty = await pool.query(`SELECT 1 FROM pool_candle_dirty_buckets WHERE chain_id=$1 AND protocol=$2
    AND pool_id=$3 AND bucket_start >= $4 AND bucket_start < $5 LIMIT 1`, params.slice(0, 5));
  if (dirty.rowCount) return { high: null, low: null, complete: false };
  const rows = await pool.query(`SELECT max(high_sqrt_price_x96)::text AS high,
    min(low_sqrt_price_x96)::text AS low FROM pool_candles
    WHERE chain_id=$1 AND protocol=$2 AND pool_id=$3 AND (
      (interval_seconds=86400 AND bucket_start >= $6 AND bucket_start < $7)
      OR (interval_seconds=60 AND bucket_start >= $4 AND bucket_start < $6)
      OR (interval_seconds=60 AND bucket_start >= $7 AND bucket_start < $5))`, params);
  const rawHigh = rows.rows[0]?.high as string | null;
  const rawLow = rows.rows[0]?.low as string | null;
  if (rawHigh === null || rawLow === null) return { high: null, low: null, complete: true };
  return { high: poolPriceInQuote(BigInt(isCurrency0 ? rawHigh : rawLow), tokenDecimals, quoteDecimals, isCurrency0),
    low: poolPriceInQuote(BigInt(isCurrency0 ? rawLow : rawHigh), tokenDecimals, quoteDecimals, isCurrency0), complete: true };
}
