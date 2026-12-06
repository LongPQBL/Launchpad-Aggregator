import type { Pool } from 'pg';
import { isRollupBackfilled } from '../charts/rollupState.js';

const DAY = 86400;
const MINUTE = 60;
const FIFTY_TWO_WEEKS = 52 * 7 * DAY;

export interface CandleHighLow { high: string | null; low: string | null; complete: boolean; dirty?: boolean }

/**
 * Use daily candles for complete UTC days and minute candles for the two partial days.
 * The rolling lower edge is rounded down to a minute, matching the candle cache's finest
 * supported resolution; this can include at most 59 seconds before the nominal 52-week cut.
 */
export async function read52WeekHighLowFromCandles(
  pool: Pool, chainId: number, tokenAddress: string, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CandleHighLow> {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) throw new Error('Invalid candle high/low time');
  const since = nowSeconds - FIFTY_TWO_WEEKS;
  const firstFullDay = Math.ceil(since / DAY) * DAY;
  const lastFullDay = Math.floor(nowSeconds / DAY) * DAY;
  const firstMinute = Math.floor(since / MINUTE) * MINUTE;
  const afterLastMinute = (Math.floor(nowSeconds / MINUTE) + 1) * MINUTE;
  const params = [chainId, tokenAddress.toLowerCase(), firstMinute, afterLastMinute,
    firstFullDay, lastFullDay];
  const status = await pool.query(`SELECT
    EXISTS (SELECT 1 FROM candle_dirty_buckets d WHERE d.chain_id = $1 AND d.token_address = $2
      AND d.bucket_start >= $3 AND d.bucket_start < $4) AS dirty,
    EXISTS (SELECT 1 FROM candle_unpriced_buckets u WHERE u.chain_id = $1 AND u.token_address = $2
      AND u.bucket_start >= $3 AND u.bucket_start < $4) AS unpriced`, params.slice(0, 4));
  const isDirty = Boolean(status.rows[0]?.dirty);
  const isUnpriced = Boolean(status.rows[0]?.unpriced);
  if (isDirty || isUnpriced) return { high: null, low: null, complete: false, ...(isDirty && !isUnpriced ? { dirty: true } : {}) };
  const result = await pool.query(`SELECT max(high::numeric)::text AS high, min(low::numeric)::text AS low
    FROM candles c WHERE c.chain_id = $1 AND c.token_address = $2 AND (
      (c.interval_seconds = 86400 AND c.bucket_start >= $5 AND c.bucket_start < $6)
      OR (c.interval_seconds = 60 AND c.bucket_start >= $3 AND c.bucket_start < $5)
      OR (c.interval_seconds = 60 AND c.bucket_start >= $6 AND c.bucket_start < $4)
    )`, params);
  return { high: result.rows[0]?.high ?? null, low: result.rows[0]?.low ?? null, complete: true };
}

// The 52-week range in USD, from the daily USD candles (each priced at the oracle rate of its own time). A day with an unpriced trade,
// an incomplete historical USD candle backfill, or a pending dirty minute in the window makes the range incomplete, and no daily candle at
// all means nothing to report. Dirty/backfill checks run sequentially BEFORE reading launch_usd_candle_buckets so READ COMMITTED snapshots
// preserve happens-before ordering with refreshDirtyCandles's atomic rebuild+clear transaction.
export async function read52WeekHighLowUsd(
  pool: Pool, chainId: number, tokenAddress: string, nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CandleHighLow> {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) throw new Error('Invalid candle high/low time');
  const token = tokenAddress.toLowerCase();
  const firstDay = Math.floor((nowSeconds - FIFTY_TWO_WEEKS) / DAY) * DAY;
  const lastDay = Math.floor(nowSeconds / DAY) * DAY;
  const afterLastMinute = (Math.floor(nowSeconds / MINUTE) + 1) * MINUTE;
  const [backfilled, dirtyStatus] = await Promise.all([
    isRollupBackfilled(pool, 'launch_usd_candles'),
    pool.query(`SELECT 1 FROM candle_dirty_buckets WHERE chain_id = $1 AND token_address = $2
      AND bucket_start >= $3 AND bucket_start < $4 LIMIT 1`, [chainId, token, firstDay, afterLastMinute]),
  ]);
  const isDirty = (dirtyStatus.rowCount ?? 0) > 0;
  if (!backfilled || isDirty) return { high: null, low: null, complete: false, ...(backfilled && isDirty ? { dirty: true } : {}) };
  const result = await pool.query(`SELECT trim_scale(max(high))::text AS high, trim_scale(min(low))::text AS low, count(*)::int AS days,
      coalesce(sum(unpriced_count), 0)::int AS unpriced
    FROM launch_usd_candle_buckets WHERE chain_id = $1 AND token_address = $2 AND interval_seconds = 86400
      AND bucket_start >= $3 AND bucket_start <= $4`,
  [chainId, token, firstDay, lastDay]);
  const row = result.rows[0];
  if (!row || row.days === 0 || row.unpriced > 0 || row.high === null || row.low === null) return { high: null, low: null, complete: false };
  return { high: row.high, low: row.low, complete: true };
}
