import type { PoolClient } from 'pg';
import { MAX_PRICE_AGE_SECONDS } from '../market/quotePricing/constants.js';
import { VOLUME_INTERVALS, distinct, finerOf, valuesList } from './volumeRollup.js';

export const MAX_USD_CANDLE_PRICE_AGE_SECONDS = MAX_PRICE_AGE_SECONDS;

/**
 * Shared SQL expression for trade USD volume (actual quote traded * historical oracle round).
 * Shared between the materialized rollup and `listUsdCandles`'s live dirty-bucket overlay so they never drift.
 */
export const USD_TRADE_VOLUME_SQL = `CASE WHEN r.answer_raw IS NULL OR r.answer_raw <= 0 OR l.quote_asset_decimals IS NULL
  OR t.timestamp - r.updated_at < 0 OR t.timestamp - r.updated_at > ${MAX_USD_CANDLE_PRICE_AGE_SECONDS} THEN NULL
  ELSE t.quote_amount_raw::numeric * r.answer_raw::numeric / power(10::numeric, l.quote_asset_decimals + r.decimals) END`;

/**
 * Shared SQL expression for per-trade USD spot price: uses the verified on-chain post-trade spot rational
 * (`price_numerator_raw / price_denominator_raw`, from `sqrtPriceX96` or replayed bonding-curve reserves)
 * multiplied by the historical oracle round in ONE exact numeric division (no intermediate scale loss,
 * and completely immune to 99% snipe tax, creator tax, LP/hook fee, and execution slippage spikes).
 */
export const USD_TRADE_SPOT_PRICE_SQL = `CASE WHEN r.answer_raw IS NULL OR r.answer_raw <= 0
  OR l.quote_asset_decimals IS NULL OR l.token_decimals IS NULL OR t.token_amount_raw = 0
  OR t.price_numerator_raw IS NULL OR t.price_denominator_raw IS NULL
  OR t.price_numerator_raw::numeric <= 0 OR t.price_denominator_raw::numeric <= 0
  OR t.timestamp - r.updated_at < 0 OR t.timestamp - r.updated_at > ${MAX_USD_CANDLE_PRICE_AGE_SECONDS} THEN NULL
  ELSE (t.price_numerator_raw::numeric * r.answer_raw::numeric)
    / (t.price_denominator_raw::numeric * power(10::numeric, r.decimals)) END`;

interface LaunchMinute { chainId: number; tokenAddress: string; bucketStart: number }

// Launch-wide USD candles, maintained like the volume rollups: a 60 s bucket is built from the trades of a dirty
// minute, every coarser bucket from the next finer one. A bucket with any unpriced trade keeps unpriced_count > 0 and is
// not served as a candle; its open/high/low/close then describe only the priced trades.
export async function rebuildUsdCandles(client: PoolClient, dirty: readonly LaunchMinute[]): Promise<void> {
  if (dirty.length === 0) return;
  for (const interval of VOLUME_INTERVALS) {
    const keys = distinct(dirty.map((row) => ({ chainId: row.chainId, tokenAddress: row.tokenAddress,
      bucketStart: Math.floor(row.bucketStart / interval) * interval })), (row) => `${row.chainId}:${row.tokenAddress}:${row.bucketStart}`);
    const list = valuesList(keys.map((row) => [row.chainId, row.tokenAddress, row.bucketStart]), ['int', 'text', 'bigint']);
    await client.query(`WITH keys(chain_id, token_address, bucket_start) AS (VALUES ${list.sql})
      DELETE FROM launch_usd_candle_buckets b USING keys k WHERE b.chain_id = k.chain_id AND b.token_address = k.token_address
        AND b.bucket_start = k.bucket_start AND b.interval_seconds = ${interval}`, list.params);
    if (interval === 60) {
      // Price comes from the trade's verified on-chain spot rational (sqrtPriceX96 / replayed curve reserves) times
      // the latest oracle round at or before (block, log), rejected when from the future or older than 24 h.
      // Volume uses the actual quote_amount_raw. The aggregate inside LATERAL keeps each minute an index range scan.
      await client.query(`WITH keys(chain_id, token_address, bucket_start) AS (VALUES ${list.sql})
        INSERT INTO launch_usd_candle_buckets (chain_id, token_address, interval_seconds, bucket_start, open, high, low, close, volume_usd, trade_count, unpriced_count)
        SELECT k.chain_id, k.token_address, 60, k.bucket_start, x.open, x.high, x.low, x.close, x.volume_usd, x.trade_count, x.unpriced_count
        FROM keys k
        JOIN launches l ON l.chain_id = k.chain_id AND l.token_address = k.token_address
        LEFT JOIN quote_usd_feeds f ON f.chain_id = l.chain_id AND f.quote_asset_address = l.quote_asset_address
          AND f.verification_status = 'verified'
        CROSS JOIN LATERAL (
          SELECT (array_agg(p.price ORDER BY p.block_number, p.log_index) FILTER (WHERE p.price IS NOT NULL))[1] AS open,
            max(p.price) AS high, min(p.price) AS low,
            (array_agg(p.price ORDER BY p.block_number DESC, p.log_index DESC) FILTER (WHERE p.price IS NOT NULL))[1] AS close,
            coalesce(sum(p.usd), 0) AS volume_usd, count(*)::int AS trade_count,
            (count(*) FILTER (WHERE p.price IS NULL OR p.usd IS NULL))::int AS unpriced_count
          FROM (
            SELECT t.block_number, t.log_index,
              ${USD_TRADE_VOLUME_SQL} AS usd,
              ${USD_TRADE_SPOT_PRICE_SQL} AS price
            FROM trades t
            JOIN venues v ON v.id = t.venue_id AND v.official = true
            LEFT JOIN LATERAL (
              SELECT answer_raw, decimals, updated_at FROM quote_usd_price_rounds
              WHERE chain_id = f.chain_id AND feed_address = f.feed_address AND (block_number, log_index) <= (t.block_number, t.log_index)
              ORDER BY block_number DESC, log_index DESC LIMIT 1
            ) r ON true
            WHERE t.chain_id = k.chain_id AND t.token_address = k.token_address
              AND t.timestamp >= k.bucket_start AND t.timestamp < k.bucket_start + 60
          ) p
          HAVING count(*) > 0
        ) x
        ON CONFLICT (chain_id, token_address, interval_seconds, bucket_start) DO UPDATE SET
          open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close,
          volume_usd = EXCLUDED.volume_usd, trade_count = EXCLUDED.trade_count, unpriced_count = EXCLUDED.unpriced_count`, list.params);
    } else {
      await client.query(`WITH keys(chain_id, token_address, bucket_start) AS (VALUES ${list.sql})
        INSERT INTO launch_usd_candle_buckets (chain_id, token_address, interval_seconds, bucket_start, open, high, low, close, volume_usd, trade_count, unpriced_count)
        SELECT k.chain_id, k.token_address, ${interval}, k.bucket_start, x.open, x.high, x.low, x.close, x.volume_usd, x.trade_count, x.unpriced_count
        FROM keys k CROSS JOIN LATERAL (
          SELECT (array_agg(b.open ORDER BY b.bucket_start) FILTER (WHERE b.open IS NOT NULL))[1] AS open,
            max(b.high) AS high, min(b.low) AS low,
            (array_agg(b.close ORDER BY b.bucket_start DESC) FILTER (WHERE b.close IS NOT NULL))[1] AS close,
            sum(b.volume_usd) AS volume_usd, sum(b.trade_count)::int AS trade_count, sum(b.unpriced_count)::int AS unpriced_count
          FROM launch_usd_candle_buckets b WHERE b.chain_id = k.chain_id AND b.token_address = k.token_address
            AND b.interval_seconds = ${finerOf(interval)} AND b.bucket_start >= k.bucket_start AND b.bucket_start < k.bucket_start + ${interval}
          HAVING count(*) > 0
        ) x
        ON CONFLICT (chain_id, token_address, interval_seconds, bucket_start) DO UPDATE SET
          open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close,
          volume_usd = EXCLUDED.volume_usd, trade_count = EXCLUDED.trade_count, unpriced_count = EXCLUDED.unpriced_count`, list.params);
    }
  }
}
