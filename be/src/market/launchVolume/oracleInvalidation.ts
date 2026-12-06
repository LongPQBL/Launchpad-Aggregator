import { sql, type SQL } from 'drizzle-orm';
import { MAX_PRICE_AGE_SECONDS } from '../quotePricing/constants.js';
import { invalidateLaunchVolume, type LaunchKey, type SqlExecutor } from './store.js';

const VOLUME_WINDOW_SECONDS = 86_400;
const PRICE_FRESHNESS_SECONDS = MAX_PRICE_AGE_SECONDS;
const CLOCK_SKEW_MARGIN_SECONDS = 300;

export interface PriceChange {
  chainId: number;
  quoteAssetAddress: string;
  feedAddress: string;
  fromBlock: bigint;
  toBlock: bigint;
}

interface KeyRow { chain_id: number; token_address: string }

function readRows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

function toKeys(rows: KeyRow[]): LaunchKey[] {
  return rows.map((row) => ({ chainId: row.chain_id, tokenAddress: row.token_address }));
}

function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}

// A price change can only move a trade's valuation if the trade is still inside the live 24-hour
// window. Bounding by that window, and by the timestamps of the rounds that changed, keeps the set
// small. Over-invalidating is safe because each recomputation is exact; missing a launch is not.
export async function invalidateForPriceChange(tx: SqlExecutor, change: PriceChange): Promise<number> {
  const windowStart = Math.floor(Date.now() / 1000) - VOLUME_WINDOW_SECONDS;
  const feed = change.feedAddress.toLowerCase();
  const boundsResult = await tx.execute(sql`
    SELECT min(updated_at)::bigint AS min_updated, max(updated_at)::bigint AS max_updated
    FROM quote_usd_price_rounds
    WHERE chain_id = ${change.chainId} AND feed_address = ${feed}
      AND block_number BETWEEN ${change.fromBlock.toString()}::bigint AND ${change.toBlock.toString()}::bigint`);
  const bounds: { min_updated: string | null; max_updated: string | null } | undefined = readRows<{ min_updated: string | null; max_updated: string | null }>(boundsResult)[0];
  const minUpdated = bounds?.min_updated == null ? null : Number(bounds.min_updated);
  const maxUpdated = bounds?.max_updated == null ? null : Number(bounds.max_updated);

  const quote = change.quoteAssetAddress.toLowerCase();

  // Historical USD candles also depend on these rounds. Rebuild every affected official-trade
  // minute so an earlier unpriced_count does not keep 52-week high/low unavailable after the
  // missing oracle history has been filled (or after a feed revocation/remap with 0 rounds yet).
  // Subtract CLOCK_SKEW_MARGIN_SECONDS from minUpdated to catch forward-skewed round timestamps,
  // and ORDER BY key to prevent deadlocks with concurrent candle workers.
  if (minUpdated !== null && maxUpdated !== null) {
    await tx.execute(sql`
      INSERT INTO candle_dirty_buckets (chain_id, token_address, bucket_start)
      SELECT DISTINCT t.chain_id, t.token_address, floor(t.timestamp / 60.0)::int * 60
      FROM trades t
      JOIN venues v ON v.id = t.venue_id AND v.official = true
      WHERE t.chain_id = ${change.chainId} AND t.quote_asset_address = ${quote}
        AND t.block_number >= ${change.fromBlock.toString()}::bigint
        AND t.timestamp >= ${Math.max(0, minUpdated - CLOCK_SKEW_MARGIN_SECONDS)}
        AND t.timestamp <= ${maxUpdated + PRICE_FRESHNESS_SECONDS}
      ORDER BY 1, 2, 3
      ON CONFLICT (chain_id, token_address, bucket_start) DO NOTHING`);
  } else {
    // Feed revoked or remapped to an unpopulated feed: dirty recent official-trade minutes for this quote.
    await tx.execute(sql`
      INSERT INTO candle_dirty_buckets (chain_id, token_address, bucket_start)
      SELECT DISTINCT t.chain_id, t.token_address, floor(t.timestamp / 60.0)::int * 60
      FROM trades t
      JOIN venues v ON v.id = t.venue_id AND v.official = true
      WHERE t.chain_id = ${change.chainId} AND t.quote_asset_address = ${quote}
        AND t.block_number >= ${change.fromBlock.toString()}::bigint
        AND t.timestamp >= ${windowStart}
      ORDER BY 1, 2, 3
      ON CONFLICT (chain_id, token_address, bucket_start) DO NOTHING`);
  }

  // Rounds strictly older than 48h cannot price any trade inside the live 24-hour volume window.
  if (maxUpdated !== null && maxUpdated + PRICE_FRESHNESS_SECONDS < windowStart) {
    return 0;
  }

  const effectiveMin = minUpdated !== null ? Math.max(windowStart, minUpdated - CLOCK_SKEW_MARGIN_SECONDS) : windowStart;
  const affectedResult = await tx.execute(sql`
    SELECT DISTINCT t.chain_id, t.token_address
    FROM trades t
    JOIN venues v ON v.id = t.venue_id AND v.official = true
    WHERE t.chain_id = ${change.chainId} AND t.quote_asset_address = ${quote}
      AND t.block_number >= ${change.fromBlock.toString()}::bigint
      AND t.timestamp >= ${effectiveMin}
      AND (${maxUpdated}::bigint IS NULL OR t.timestamp <= ${maxUpdated === null ? 0 : maxUpdated + PRICE_FRESHNESS_SECONDS})`);
  const keys = toKeys(readRows<KeyRow>(affectedResult));
  await invalidateLaunchVolume(tx, keys, new Date());
  return keys.length;
}

// Mirrors the per-launch coverage rule in api/store.ts (launchCoverageSql): a launch depends on its
// own source, the lifecycle source for V2, and each official venue's curve, V4 pool, or V3 trades source.
export async function invalidateForCoverageChange(tx: SqlExecutor, sourceIds: readonly string[]): Promise<number> {
  if (sourceIds.length === 0) return 0;
  const ids = textArray(sourceIds);
  const affectedResult = await tx.execute(sql`
    SELECT DISTINCT l.chain_id, l.token_address
    FROM launches l
    WHERE l.source_id = ANY(${ids})
      OR (l.protocol_version = 'v2' AND 'pons-v2-lifecycle' = ANY(${ids}))
      OR EXISTS (
        SELECT 1 FROM venues v
        WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true
          AND ((v.kind = 'curve' AND 'pons-v2-curve' = ANY(${ids}))
            OR (v.kind = 'v4_pool' AND (('pons-v2-v4:' || v.ref) = ANY(${ids}) OR v.source_id = ANY(${ids})))
            OR (v.kind = 'v3_pool' AND (l.source_id || '-trades') = ANY(${ids}))))`);
  const keys = toKeys(readRows<KeyRow>(affectedResult));
  if (keys.length > 0) {
    const chainIds = sql`ARRAY[${sql.join(keys.map((key) => sql`${key.chainId}`), sql`, `)}]::int[]`;
    const tokenAddresses = sql`ARRAY[${sql.join(keys.map((key) => sql`${key.tokenAddress}`), sql`, `)}]::text[]`;
    // Stats computed while a source was backfilling contain intentionally withheld prices/FDV.
    // Once coverage changes, make them due immediately so the stats worker recomputes them on its
    // next pass instead of leaving those nulls visible until the normal market-data TTL expires.
    await tx.execute(sql`UPDATE launch_stats s SET refresh_requested_at = now()
      WHERE (s.chain_id, s.token_address) IN (
        SELECT changed.chain_id, changed.token_address
        FROM unnest(${chainIds}, ${tokenAddresses}) AS changed(chain_id, token_address)
      )`);
  }
  await invalidateLaunchVolume(tx, keys, new Date());
  return keys.length;
}
