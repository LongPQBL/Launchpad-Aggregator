import type { Pool } from 'pg';
import { DEFAULT_CHAIN_ID } from '../chains/registry.js';
import { mapWithConcurrency } from '../indexer/concurrency.js';
import { isDirectOracleFeed } from '../market/quotePricing/derivedReference.js';
import { resolveVerifiedFeed } from '../market/quotePricing/feedRegistry.js';
import { getLaunchpadV4Hooks } from '../launchpads/registry.js';
import { calculateTvlUsd } from '../market/tvlValue.js';
import { readUsdPrice, type UsdPriceClient } from '../market/usdPricing.js';
import { readPoolAmounts, type PoolAmounts } from './poolAmounts.js';
import { assetDecimals } from './stats.js';
import { insertTvlSnapshot, pruneTvlSnapshots } from './tvlSnapshots.js';

/** True when a pool uses an official Pons V2 or V3 hook on `chainId` (whose single-sided launch liquidity is factory-initialized). */
export function isPonsPoolHook(hooks: string | null | undefined, chainId: number = DEFAULT_CHAIN_ID): boolean {
  if (typeof hooks !== 'string') return false;
  const lower = hooks.toLowerCase();
  return getLaunchpadV4Hooks('pons', chainId).some((h) => h.toLowerCase() === lower);
}

/** True when a pool is an official launch venue (e.g. Pons V1 Uniswap V3 pool, Pons V2 graduated V4 pool, or Pons V3 V4 pool). */
export async function isOfficialLaunchPool(pool: Pool, chainId: number, poolId: string): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM venues WHERE chain_id = $1 AND ref = $2 AND official = true AND kind IN ('v4_pool', 'v3_pool') LIMIT 1`,
    [chainId, poolId.toLowerCase()],
  ).catch(() => ({ rowCount: 0 }));
  return (res.rowCount ?? 0) > 0;
}

/** Max implied unverified-token-to-quote ratio for arbitrary non-Pons pools without a dual USD feed. */
export const UNVERIFIED_TOKEN_TVL_CAP_MULTIPLE = 10n;

export const MIN_RETENTION_HOURS = 26;
const MIN_INTERVAL_SECONDS = 60;
// Spacing is the interval plus the cycle's own duration, so it must stay well under the 4h-wide (+-2h)
// comparison window or a read can find no snapshot.
const MAX_INTERVAL_SECONDS = 10_800;

export interface SnapshotConfig { intervalSeconds: number; retentionHours: number }

export function parseSnapshotConfig(env: Record<string, string | undefined>): SnapshotConfig {
  const intervalSeconds = Number(env.POOL_TVL_SNAPSHOT_INTERVAL_SECONDS ?? 3600);
  const retentionHours = Number(env.POOL_TVL_SNAPSHOT_RETENTION_HOURS ?? 168);
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < MIN_INTERVAL_SECONDS || intervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`POOL_TVL_SNAPSHOT_INTERVAL_SECONDS must be an integer between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS} so a snapshot always falls inside the 24h comparison window`);
  }
  if (!Number.isFinite(retentionHours) || retentionHours < MIN_RETENTION_HOURS) {
    throw new Error(`POOL_TVL_SNAPSHOT_RETENTION_HOURS must be >= ${MIN_RETENTION_HOURS} so pruning can never delete the snapshot the 24h comparison needs`);
  }
  return { intervalSeconds, retentionHours };
}

export interface CatalogRow { chain_id: number; protocol: 'uniswap_v4' | 'uniswap_v3' | 'uniswap_v2'; pool_id: string; currency0: string; currency1: string; fee: number; tick_spacing: number; hooks: string }

/** The side of a pool whose asset has a verified USD feed (preferring Tier-0 direct oracles over Tier-1 derived feeds, currency0 first), or null when neither does. */
export async function pickQuoteSide(pool: Pool, chainId: number, currency0: string, currency1: string): Promise<string | null> {
  const [feed0, feed1] = await Promise.all([
    resolveVerifiedFeed(pool, chainId, currency0),
    resolveVerifiedFeed(pool, chainId, currency1),
  ]);
  if (feed0 && isDirectOracleFeed(feed0)) return currency0;
  if (feed1 && isDirectOracleFeed(feed1)) return currency1;
  if (feed0) return currency0;
  if (feed1) return currency1;
  return null;
}

/** USD TVL of a pool from both sides' amounts and spot price, valued through the quote side (and independent token feed when present); null when it cannot be valued. */
export function tvlFromAmounts(row: Pick<CatalogRow, 'protocol' | 'currency0' | 'hooks'> & { chain_id?: number }, amounts: PoolAmounts, quoteAddress: string,
  decimals0: number, decimals1: number, quoteUsdPrice: number, otherUsdPrice?: number | null, officialLaunch = false): string | null {
  const quoteIsCurrency0 = quoteAddress === row.currency0;
  const exempt = officialLaunch || isPonsPoolHook(row.hooks, row.chain_id ?? DEFAULT_CHAIN_ID);
  return calculateTvlUsd({
    tokenRaw: quoteIsCurrency0 ? amounts.amount1 : amounts.amount0,
    quoteRaw: quoteIsCurrency0 ? amounts.amount0 : amounts.amount1,
    blockNumber: amounts.blockNumber, basis: row.protocol === 'uniswap_v4' ? 'pool_principal' : 'pool_custody', sqrtPriceX96: amounts.sqrtPriceX96,
    tokenIsCurrency0: !quoteIsCurrency0,
  }, quoteIsCurrency0 ? decimals0 : decimals1, quoteIsCurrency0 ? decimals1 : decimals0, quoteUsdPrice, {
    tokenUsdPrice: otherUsdPrice ?? null,
    maxUnverifiedTokenMultiple: exempt ? null : UNVERIFIED_TOKEN_TVL_CAP_MULTIPLE,
  });
}

/** Current verified pool TVL from one pinned chain read; does not need the snapshot worker. */
export async function readCurrentPoolTvl(pool: Pool, client: UsdPriceClient, row: CatalogRow, nowSeconds: number): Promise<{
  chainId: number; protocol: CatalogRow['protocol']; poolId: string; blockNumber: bigint; capturedAtSeconds: number;
  coreAmount0Raw: bigint; coreAmount1Raw: bigint; sqrtPriceX96: bigint; quoteAddress: string; tvlUsd: string;
} | null> {
  const quoteAddress = await pickQuoteSide(pool, row.chain_id, row.currency0, row.currency1);
  if (quoteAddress === null) return null;
  const otherAddress = quoteAddress === row.currency0 ? row.currency1 : row.currency0;
  const dbLookup = { pool, chainId: row.chain_id };
  const [decimals0, decimals1, quoteUsd, otherUsd, officialLaunch] = await Promise.all([
    assetDecimals(client, row.currency0, dbLookup),
    assetDecimals(client, row.currency1, dbLookup),
    readUsdPrice(pool, client, row.chain_id, quoteAddress, () => nowSeconds * 1000),
    readUsdPrice(pool, client, row.chain_id, otherAddress, () => nowSeconds * 1000).catch(() => null),
    isOfficialLaunchPool(pool, row.chain_id, row.pool_id),
  ]);
  if (decimals0 === null || decimals1 === null || !quoteUsd) return null;
  const amounts = await readPoolAmounts(client, { chainId: row.chain_id, protocol: row.protocol, poolId: row.pool_id, currency0: row.currency0, currency1: row.currency1,
    fee: row.fee, tick_spacing: row.tick_spacing, hooks: row.hooks });
  if (!amounts) return null;
  const tvlUsd = tvlFromAmounts(row, amounts, quoteAddress, decimals0, decimals1, quoteUsd.priceUsd, otherUsd?.priceUsd ?? null, officialLaunch);
  if (tvlUsd === null) return null;
  return {
    chainId: row.chain_id, protocol: row.protocol, poolId: row.pool_id, blockNumber: amounts.blockNumber,
    capturedAtSeconds: nowSeconds, coreAmount0Raw: amounts.amount0, coreAmount1Raw: amounts.amount1,
    sqrtPriceX96: amounts.sqrtPriceX96, quoteAddress, tvlUsd,
  };
}

async function captureOne(pool: Pool, client: UsdPriceClient, row: CatalogRow, nowSeconds: number): Promise<boolean> {
  const snapshot = await readCurrentPoolTvl(pool, client, row, nowSeconds);
  if (!snapshot) return false;
  await insertTvlSnapshot(pool, snapshot);
  return true;
}

/** Captures a fresh TVL snapshot for a single pool right after a live swap, returning its token pair if saved. */
export async function capturePoolTvlById(
  pool: Pool, client: UsdPriceClient, chainId: number, poolId: string, nowSeconds: number,
): Promise<{ poolId: string; poolTokens: [string, string] } | null> {
  const res = await pool.query<CatalogRow>(
    `SELECT chain_id, protocol, pool_id, currency0, currency1, fee, tick_spacing, hooks
     FROM pool_catalog WHERE verified = true AND chain_id = $1 AND pool_id = $2 LIMIT 1`,
    [chainId, poolId.toLowerCase()],
  );
  const row = res.rows[0];
  if (!row) return null;
  const saved = await captureOne(pool, client, row, nowSeconds);
  return saved ? { poolId: row.pool_id, poolTokens: [row.currency0, row.currency1] } : null;
}

/** One pass over every verified pool (V4, V3 and V2) on the chain this worker's RPC client serves. A pool that cannot be read or priced is skipped, never stored as a guess. */
export async function captureTvlSnapshots(pool: Pool, client: UsdPriceClient, nowSeconds: number,
  log: (message: string, error: unknown) => void = (message, error) => console.error(message, error),
  chainId: number = client.chain?.id ?? DEFAULT_CHAIN_ID,
): Promise<{ captured: number; skipped: number }> {
  // Prioritize pools without any TVL snapshot yet (then oldest snapshot) so fresh pools get TVL quickly.
  const pools = (await pool.query(`SELECT p.chain_id, p.protocol, p.pool_id, p.currency0, p.currency1, p.fee, p.tick_spacing, p.hooks
    FROM pool_catalog p
    LEFT JOIN LATERAL (
      SELECT captured_at FROM pool_tvl_snapshots s
      WHERE s.chain_id = p.chain_id AND s.protocol = p.protocol AND s.pool_id = p.pool_id
      ORDER BY s.captured_at DESC LIMIT 1
    ) latest ON true
    WHERE p.verified=true AND p.chain_id=$1
    ORDER BY latest.captured_at ASC NULLS FIRST, p.block_number DESC`, [chainId])).rows as CatalogRow[];
  let captured = 0;
  let skipped = 0;
  const concurrency = Math.max(1, Math.min(8, Number(process.env.POOL_TVL_SNAPSHOT_CONCURRENCY ?? 6)));
  await mapWithConcurrency(pools, concurrency, async (row) => {
    try {
      if (await captureOne(pool, client, row, nowSeconds)) captured += 1; else skipped += 1;
    } catch (error) {
      skipped += 1;
      log(`TVL snapshot failed for pool ${row.pool_id}`, error);
    }
  });
  return { captured, skipped };
}

/** Capture, then prune — pruning runs even if the capture pass throws, so an outage cannot grow the table. */
export async function runSnapshotCycle(pool: Pool, client: UsdPriceClient, config: SnapshotConfig,
  nowSeconds: number, chainId: number = client.chain?.id ?? DEFAULT_CHAIN_ID): Promise<{ captured: number; skipped: number; pruned: number }> {
  const outcome = await captureTvlSnapshots(pool, client, nowSeconds, undefined, chainId).then(
    (result) => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error }));
  const pruned = await pruneTvlSnapshots(pool, nowSeconds - config.retentionHours * 3600);
  if (!outcome.ok) throw outcome.error;
  return { ...outcome.result, pruned };
}
