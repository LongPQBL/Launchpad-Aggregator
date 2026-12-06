import type { Pool } from 'pg';
import type { StatsFields } from './store.js';
import { NULL_TVL } from '../market/tvlStats.js';

export interface LaunchKeyRef { chainId: number; tokenAddress: string }
export interface LaunchStatsSnapshot { stats: StatsFields; computedAt: Date }
export interface WriteLaunchStatsOptions {
  /** Preserve existing 52W quote extrema when the latest recompute only saw a transient dirty candle bucket. */
  preserveWeek52Quote?: boolean;
  /** Preserve existing 52W USD extrema when the latest recompute only saw a transient dirty candle bucket. */
  preserveWeek52Usd?: boolean;
}

// `startedAt` is when the inputs were read: a refresh requested after that moment is not satisfied by this write and stays queued.
export async function writeLaunchStats(pool: Pool, chainId: number, tokenAddress: string, stats: StatsFields, computedAt: Date,
  startedAt: Date = computedAt, options: WriteLaunchStatsOptions = {}): Promise<void> {
  const preserveWeek52Quote = options.preserveWeek52Quote === true;
  const preserveWeek52Usd = options.preserveWeek52Usd === true;
  // Skips a launch that was removed (for example by reorg repair) after it was read for recomputation.
  await pool.query(`INSERT INTO launch_stats (chain_id, token_address, stats, computed_at, refresh_requested_at)
    SELECT chain_id, token_address, $3, $4,
      CASE WHEN $3::jsonb->>'tvlUnavailableReason' = 'rpc_behind_launch' OR $6 OR $7 THEN now() ELSE NULL END
    FROM launches WHERE chain_id = $1 AND token_address = $2
    ON CONFLICT (chain_id, token_address) DO UPDATE SET stats = (
      CASE
        WHEN EXCLUDED.stats->>'tvlUnavailableReason' IN ('chain_read_failed', 'quote_price_read_failed', 'onchain_read_failed', 'rpc_behind_launch')
        THEN EXCLUDED.stats || jsonb_strip_nulls(jsonb_build_object(
          'tvlUsd', CASE WHEN EXCLUDED.stats->>'tvlUsd' IS NULL THEN launch_stats.stats->'tvlUsd' ELSE NULL END,
          'tvlBasis', CASE WHEN EXCLUDED.stats->>'tvlUsd' IS NULL THEN launch_stats.stats->'tvlBasis' ELSE NULL END,
          'tvlBlockNumber', CASE WHEN EXCLUDED.stats->>'tvlUsd' IS NULL THEN launch_stats.stats->'tvlBlockNumber' ELSE NULL END,
          'tvlPriceSource', CASE WHEN EXCLUDED.stats->>'tvlUsd' IS NULL THEN launch_stats.stats->'tvlPriceSource' ELSE NULL END,
          'tvlPriceUpdatedAt', CASE WHEN EXCLUDED.stats->>'tvlUsd' IS NULL THEN launch_stats.stats->'tvlPriceUpdatedAt' ELSE NULL END,
          'fdvUsd', CASE WHEN EXCLUDED.stats->>'fdvUsd' IS NULL THEN launch_stats.stats->'fdvUsd' ELSE NULL END,
          'marketCapUsd', CASE WHEN EXCLUDED.stats->>'marketCapUsd' IS NULL THEN launch_stats.stats->'marketCapUsd' ELSE NULL END,
          'priceUsd', CASE WHEN EXCLUDED.stats->>'priceUsd' IS NULL THEN launch_stats.stats->'priceUsd' ELSE NULL END))
        ELSE EXCLUDED.stats END
      ) || jsonb_strip_nulls(jsonb_build_object(
        'week52High', CASE WHEN $6 AND EXCLUDED.stats->>'week52High' IS NULL THEN launch_stats.stats->'week52High' ELSE NULL END,
        'week52Low', CASE WHEN $6 AND EXCLUDED.stats->>'week52Low' IS NULL THEN launch_stats.stats->'week52Low' ELSE NULL END,
        'week52HighUsd', CASE WHEN $7 AND EXCLUDED.stats->>'week52HighUsd' IS NULL THEN launch_stats.stats->'week52HighUsd' ELSE NULL END,
        'week52LowUsd', CASE WHEN $7 AND EXCLUDED.stats->>'week52LowUsd' IS NULL THEN launch_stats.stats->'week52LowUsd' ELSE NULL END
      )),
      computed_at = CASE
        WHEN EXCLUDED.stats->>'tvlUnavailableReason' IN ('chain_read_failed', 'quote_price_read_failed', 'onchain_read_failed', 'rpc_behind_launch')
          AND (
            (EXCLUDED.stats->>'tvlUsd' IS NULL AND launch_stats.stats->>'tvlUsd' IS NOT NULL)
            OR (EXCLUDED.stats->>'fdvUsd' IS NULL AND launch_stats.stats->>'fdvUsd' IS NOT NULL)
            OR (EXCLUDED.stats->>'marketCapUsd' IS NULL AND launch_stats.stats->>'marketCapUsd' IS NOT NULL)
            OR (EXCLUDED.stats->>'priceUsd' IS NULL AND launch_stats.stats->>'priceUsd' IS NOT NULL)
          )
        THEN launch_stats.computed_at
        ELSE EXCLUDED.computed_at END,
      refresh_requested_at = CASE
        WHEN EXCLUDED.stats->>'tvlUnavailableReason' = 'rpc_behind_launch' OR $6 OR $7 THEN COALESCE(launch_stats.refresh_requested_at, now())
        WHEN launch_stats.refresh_requested_at > $5 THEN launch_stats.refresh_requested_at
        ELSE NULL END`,
  [chainId, tokenAddress.toLowerCase(), JSON.stringify(stats), computedAt, startedAt, preserveWeek52Quote, preserveWeek52Usd]);
}

// Price, FDV, market cap, TVL and the 1h/1d changes move with the market, so a stored figure older than this is unavailable
// (null), not the last computed value. The 52-week range changes slowly and keeps its last value. The worker refreshes every 5 minutes.
export const MARKET_STATS_MAX_AGE_MS = Number(process.env.MARKET_STATS_MAX_AGE_MS ?? 3_600_000);

export function expireMarketStats(stats: StatsFields, computedAt: Date | null, now: Date = new Date()): StatsFields {
  if (computedAt && now.getTime() - computedAt.getTime() <= MARKET_STATS_MAX_AGE_MS) return stats;
  return { ...stats, ...NULL_TVL, fdvUsd: null, marketCapUsd: null, priceUsd: null, change1h: null, change1d: null };
}

// Keyed by `${chainId}:${tokenAddress}`. A launch with no row yet is absent, not zero: callers render it as unavailable.
export async function readLaunchStats(pool: Pool, keys: readonly LaunchKeyRef[]): Promise<Map<string, StatsFields>> {
  const found = new Map<string, StatsFields>();
  if (keys.length === 0) return found;
  const result = await pool.query(`SELECT s.chain_id, s.token_address, s.stats, s.computed_at FROM launch_stats s
    JOIN unnest($1::int[], $2::text[]) AS k(chain_id, token_address) ON k.chain_id = s.chain_id AND k.token_address = s.token_address`,
  [keys.map((key) => key.chainId), keys.map((key) => key.tokenAddress.toLowerCase())]);
  for (const row of result.rows) found.set(`${row.chain_id}:${row.token_address}`, expireMarketStats(row.stats as StatsFields, row.computed_at ?? null));
  return found;
}

export async function readLaunchStatsSnapshots(pool: Pool, keys: readonly LaunchKeyRef[]): Promise<Map<string, LaunchStatsSnapshot>> {
  const found = new Map<string, LaunchStatsSnapshot>();
  if (keys.length === 0) return found;
  const result = await pool.query(`SELECT s.chain_id, s.token_address, s.stats, s.computed_at FROM launch_stats s
    JOIN unnest($1::int[], $2::text[]) AS k(chain_id, token_address) ON k.chain_id = s.chain_id AND k.token_address = s.token_address`,
  [keys.map((key) => key.chainId), keys.map((key) => key.tokenAddress.toLowerCase())]);
  for (const row of result.rows) {
    const computedAt = new Date(row.computed_at);
    found.set(`${row.chain_id}:${row.token_address}`, {
      stats: expireMarketStats(row.stats as StatsFields, computedAt), computedAt,
    });
  }
  return found;
}
