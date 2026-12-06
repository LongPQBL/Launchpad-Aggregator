import type { Pool } from 'pg';
import { hasLiveRpc, resolveChainClient, type RpcClientProvider } from '../chains/clients.js';
import type { UsdPriceClient } from '../market/usdPricing.js';
import { getQuoteFeedRegistryForChain } from '../market/quoteFeedRegistry.js';
import { readPoolCandles, type PoolCandleResponse } from '../pools/candleCache.js';
import { assetDecimals, readPoolRollingVolume, readPoolStats, readPoolTrades, type PoolStats, type PoolTradeResponse, type PoolKey } from '../pools/stats.js';
import { intervalTtlMemo } from '../charts/intervalMemo.js';
import { readPoolHistory, type PoolDayHistory } from '../pools/history.js';
import { readPoolLiquidityAnswer, type PoolLiquidityAnswer } from '../pools/liquidity.js';
import { swrMemo, ttlMemo } from './ttlMemo.js';
import type { ApiEventBus } from './events.js';

import { createTokenMetadataResolver, type TokenMetadata } from '../pools/tokenMetadata.js';

export interface PoolSummary extends PoolStats {
  chainId: number; protocol: PoolKey['protocol']; poolId: string;
  currency0: string; currency1: string; displayedToken: string;
  currency0Symbol: string | null; currency0Name: string | null; currency0LogoUri: string | null;
  currency0Decimals: number | null;
  currency1Symbol: string | null; currency1Name: string | null; currency1LogoUri: string | null;
  currency1Decimals: number | null;
  fee: number; tickSpacing: number; hooks: string; createdBlock: string;
  createdTimestamp: number | null;
  ponsDesignated: boolean; launchTokenAddress: string | null;
  /** USD volume over the last 30 UTC days; null when any day is unpriced or the pool is still being indexed. */
  volume30dUsd: string | null;
}
// A static fee of 10% or more (fee is in hundredths of a basis point). 0x800000 and above is the dynamic-fee flag, not a rate.
export const HIGH_FEE_PIPS = 100_000;
export const DYNAMIC_FEE_FLAG = 0x800000;
export type PoolListSort = 'tvlUsd' | 'recent';
export interface PoolListQuery { limit: number; cursor?: string; chainId?: number; tokenAddress?: string;
  protocol?: PoolKey['protocol']; excludeOfficial?: boolean;
  sort?: PoolListSort;
  /** Leave out pools whose static fee is 10% or more (see HIGH_FEE_PIPS): thousands of these are created a day. A dynamic-fee flag is not a rate and is never hidden. */
  hideHighFee?: boolean }
export interface PoolPage { items: PoolSummary[]; nextCursor: string | null; supportedProtocols: readonly string[] }
export interface PoolApiStore {
  listPools(query: PoolListQuery): Promise<PoolPage>;
  getPool(key: PoolKey, displayedToken?: string): Promise<PoolSummary | null>;
  resolvePoolSide(key: PoolKey, displayedToken?: string): Promise<string | null>;
  listPoolTrades(key: PoolKey, displayedToken: string, query: { limit: number; cursor?: string }): Promise<{ items: PoolTradeResponse[]; nextCursor: string | null }>;
  listPoolCandles(key: PoolKey, displayedToken: string, intervalSeconds: number, before?: number): Promise<{ items: PoolCandleResponse[]; complete: boolean }>;
  // Optional so test doubles that predate the daily history keep compiling; the route answers 503 without it.
  /** Liquidity per price range and depth read from the chain; null for a V2 pair or an unknown pool. Optional like the history, 503 without it. */
  getPoolLiquidity?(key: PoolKey): Promise<PoolLiquidityAnswer | null>;
  listPoolHistory?(key: PoolKey, window: { intervalSeconds: number; buckets: number }): Promise<{ items: PoolDayHistory[]; complete: boolean; intervalSeconds?: number }>;
}

const POOL_SUMMARY_CONCURRENCY = 6;

function onlyInWindowEntities(): boolean {
  return process.env.API_ONLY_IN_WINDOW_ENTITIES === 'true';
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
  return results;
}

interface Row { chain_id: number; protocol: PoolKey['protocol']; pool_id: string; currency0: string; currency1: string;
  fee: number; tick_spacing: number; hooks: string; block_number: string; log_index: number;
  launch_token_address: string | null; pons_designated: boolean; sort_tvl_usd: string }
const supportedSourceSql = `(p.protocol='uniswap_v4' OR EXISTS (SELECT 1 FROM pool_source_audits a
  WHERE a.chain_id=p.chain_id AND a.protocol=p.protocol AND a.status='complete'))`;

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const MAX_PG_INT = 2_147_483_647;
const MAX_BLOCK_TIME_CACHE_ENTRIES = 2_000;

function decodeRecentCursor(value: string): { block: bigint; log: number; chain: number; protocol: string; poolId: string } {
  try {
    const raw: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(raw) || raw.length !== 6 || raw[0] !== 'recent'
      || typeof raw[1] !== 'string' || !/^\d+$/.test(raw[1])
      || !Number.isSafeInteger(raw[2]) || raw[2] < 0 || raw[2] > MAX_PG_INT
      || !Number.isSafeInteger(raw[3]) || raw[3] < 1 || raw[3] > MAX_PG_INT
      || !['uniswap_v4', 'uniswap_v3', 'uniswap_v2'].includes(raw[4])
      || typeof raw[5] !== 'string' || !(raw[4] === 'uniswap_v4'
        ? /^0x[0-9a-f]{64}$/.test(raw[5]) : /^0x[0-9a-f]{40}$/.test(raw[5]))) throw new Error('bad');
    const block = BigInt(raw[1]);
    if (block > MAX_PG_BIGINT) throw new Error('bad');
    return { block, log: raw[2] as number, chain: raw[3] as number, protocol: raw[4], poolId: raw[5] };
  } catch { throw new Error('Invalid pool cursor'); }
}
function encodeRecentCursor(row: Row): string {
  return Buffer.from(JSON.stringify(['recent', String(row.block_number), Number(row.log_index), Number(row.chain_id),
    row.protocol, row.pool_id])).toString('base64url');
}
function decodeCursor(value: string): { tvl: string; block: bigint; log: number; chain: number; protocol: string; poolId: string } {
  try {
    const raw: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(raw) || raw.length !== 6
      || typeof raw[0] !== 'string' || raw[0].length > 120 || !/^-?\d+(?:\.\d+)?$/.test(raw[0])
      || typeof raw[1] !== 'string' || !/^\d+$/.test(raw[1])
      || !Number.isSafeInteger(raw[2]) || raw[2] < 0 || raw[2] > MAX_PG_INT
      || !Number.isSafeInteger(raw[3]) || raw[3] < 1 || raw[3] > MAX_PG_INT
      || !['uniswap_v4', 'uniswap_v3', 'uniswap_v2'].includes(raw[4])
      || typeof raw[5] !== 'string' || !(raw[4] === 'uniswap_v4'
        ? /^0x[0-9a-f]{64}$/.test(raw[5]) : /^0x[0-9a-f]{40}$/.test(raw[5]))) throw new Error('bad');
    const block = BigInt(raw[1]);
    if (block > MAX_PG_BIGINT) throw new Error('bad');
    return { tvl: raw[0], block, log: raw[2] as number, chain: raw[3] as number,
      protocol: raw[4], poolId: raw[5] };
  } catch { throw new Error('Invalid pool cursor'); }
}
function encodeCursor(row: Row): string {
  return Buffer.from(JSON.stringify([String(row.sort_tvl_usd), String(row.block_number), Number(row.log_index), Number(row.chain_id),
    row.protocol, row.pool_id])).toString('base64url');
}

export function createPoolApiStore(pool: Pool, rpcClient?: RpcClientProvider,
  tokenMetadataResolver?: { resolve(address: string): Promise<TokenMetadata> },
  events?: ApiEventBus): PoolApiStore {
  const clientFor = (chainId: number): UsdPriceClient | undefined => resolveChainClient(rpcClient, chainId);
  const resolversByChain = new Map<number, ReturnType<typeof createTokenMetadataResolver>>();
  const metadataResolverFor = (chainId: number): { resolve(address: string): Promise<TokenMetadata> } | undefined => {
    if (tokenMetadataResolver) return tokenMetadataResolver;
    let resolver = resolversByChain.get(chainId);
    if (!resolver) {
      const client = clientFor(chainId);
      if (!client) return undefined;
      resolver = createTokenMetadataResolver(client, getQuoteFeedRegistryForChain(chainId));
      resolversByChain.set(chainId, resolver);
    }
    return resolver;
  };
  const blockTimeCache = new Map<string, number>();
  const inFlightBlockTimes = new Map<string, Promise<number | null>>();
  const poolHistoryMemo = intervalTtlMemo(
    (_key: string, arg: { key: PoolKey; window: { intervalSeconds: number; buckets: number } }) =>
      readPoolHistory(pool, arg.key, { ...arg.window, asOf: Math.floor(Date.now() / 1000), rpcClient: clientFor(arg.key.chainId) }),
    (arg) => arg.window.intervalSeconds);
  // Reading every tick costs RPC calls; a minute of reuse per pool keeps a busy page from repeating it.
  const poolLiquidityMemo = ttlMemo((_key: string, arg: PoolKey) => {
    const client = clientFor(arg.chainId);
    if (!client?.getBlockNumber) return Promise.resolve(null);
    return readPoolLiquidityAnswer(pool, client as never, arg);
  }, 60_000, Date.now, { shouldCache: (v) => v !== null });
  const emptyMetadata: TokenMetadata = { symbol: null, name: null, logoUri: null };
  // A token launched on a launchpad carries its own name, symbol and logo in `launches`; the asset directory only knows quote assets.
  // Only a found logo is kept (a launch's logo can still arrive from the metadata enrichment). Bounded to prevent unbounded heap growth.
  const MAX_LAUNCHED_METADATA_ENTRIES = 5_000;
  const launchedMetadata = new Map<string, TokenMetadata>();
  async function launchedTokenMetadata(chainId: number, address: string): Promise<TokenMetadata | null> {
    const key = `${chainId}:${address.toLowerCase()}`;
    const cached = launchedMetadata.get(key);
    if (cached) return cached;
    const found = (await pool.query('SELECT name, symbol, logo_uri FROM launches WHERE chain_id = $1 AND token_address = $2', [chainId, address.toLowerCase()])).rows[0];
    if (!found) return null;
    const metadata = { name: found.name ?? null, symbol: found.symbol ?? null, logoUri: found.logo_uri ?? null };
    if (metadata.logoUri !== null) {
      if (launchedMetadata.size >= MAX_LAUNCHED_METADATA_ENTRIES) {
        const oldest = launchedMetadata.keys().next().value;
        if (oldest !== undefined) launchedMetadata.delete(oldest);
      }
      launchedMetadata.set(key, metadata);
    }
    return metadata;
  }
  async function currencyMetadata(chainId: number, address: string): Promise<TokenMetadata> {
    let resolved = emptyMetadata;
    const resolver = metadataResolverFor(chainId);
    if (resolver) try { resolved = await resolver.resolve(address); } catch { resolved = emptyMetadata; }
    if (resolved.logoUri !== null && resolved.symbol !== null && resolved.name !== null) return resolved;
    const launched = await launchedTokenMetadata(chainId, address).catch(() => null);
    return launched === null ? resolved
      : { name: resolved.name ?? launched.name, symbol: resolved.symbol ?? launched.symbol, logoUri: resolved.logoUri ?? launched.logoUri };
  }
  async function createdTimestamp(chainId: number, block: string): Promise<number | null> {
    const cacheKey = `${chainId}:${block}`;
    const hit = blockTimeCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const inflight = inFlightBlockTimes.get(cacheKey);
    if (inflight) return inflight;
    const load = (async (): Promise<number | null> => {
      let timestamp: number | null = null;
      try {
        const obs = await pool.query<{ timestamp: string | number }>(
          'SELECT timestamp FROM pool_trades WHERE chain_id = $1 AND block_number = $2 LIMIT 1',
          [chainId, block],
        );
        const val = obs.rows[0]?.timestamp;
        if (val !== undefined && val !== null && Number.isSafeInteger(Number(val)) && Number(val) > 0) {
          timestamp = Number(val);
        }
      } catch { /* fall through to RPC */ }
      if (timestamp === null) {
        const client = clientFor(chainId) as (UsdPriceClient & {
          getBlock?: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint }> }) | undefined;
        if (client?.getBlock) try {
          const value = Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp);
          if (Number.isSafeInteger(value) && value > 0) timestamp = value;
        } catch { /* Historical block unavailable; leave age unknown. */ }
      }
      // RPC errors are transient. Caching null here makes every pool created at that block show no age
      // for the lifetime of the API process, even after the RPC starts answering again.
      if (timestamp !== null) {
        if (blockTimeCache.size >= MAX_BLOCK_TIME_CACHE_ENTRIES) {
          const oldest = blockTimeCache.keys().next().value;
          if (oldest !== undefined) blockTimeCache.delete(oldest);
        }
        blockTimeCache.set(cacheKey, timestamp);
      }
      return timestamp;
    })().finally(() => { inFlightBlockTimes.delete(cacheKey); });
    inFlightBlockTimes.set(cacheKey, load);
    return load;
  }
  const readSupportedProtocols = async (chainId?: number): Promise<PoolKey['protocol'][]> => {
    const result = await pool.query(`SELECT DISTINCT a.protocol FROM pool_source_audits a
      WHERE a.status='complete' AND ($1::integer IS NULL OR a.chain_id=$1)`, [chainId ?? null]);
    const additional = result.rows.map((row) => String(row.protocol)).filter((value): value is 'uniswap_v3' | 'uniswap_v2' =>
      value === 'uniswap_v3' || value === 'uniswap_v2');
    return ['uniswap_v4', ...additional];
  };
  const supportedProtocolsMemo = events
    ? ttlMemo((_key: string, chainId?: number) => readSupportedProtocols(chainId), 15_000)
    : null;
  function supportedProtocols(chainId?: number): Promise<PoolKey['protocol'][]> {
    return supportedProtocolsMemo ? supportedProtocolsMemo(chainId === undefined ? 'all' : String(chainId), chainId) : readSupportedProtocols(chainId);
  }
  const volume30d = swrMemo(async (_cacheKey: string, arg?: { key: PoolKey; createdBlock: string; createdTimestamp: number | null }): Promise<string | null> => {
    if (!arg) return null;
    const { key } = arg;
    try {
      return await readPoolRollingVolume(pool, key, {
        seconds: 30 * 86_400,
        end: Math.floor(Date.now() / 1000),
        rpcClient: clientFor(key.chainId),
        createdTimestamp: arg.createdTimestamp,
        allowPartialWindow: true,
      });
    } catch { return null; }
  }, 30_000, 300_000);
  // First-page pool list cache (both global /v1/pools and per-token /v1/launches/:chain/:token/pools) when backed by an event bus:
  // shares concurrent/recent reads and drops matching entries immediately on pool.changed / coverage.changed.
  const POOL_LIST_CACHE_TTL_MS = 5_000;
  const MAX_POOL_LIST_CACHE_ENTRIES = 64;
  const poolListCache = events
    ? new Map<string, { at: number; chainId?: number; tokenAddress?: string; value: Promise<PoolPage> }>()
    : null;
  // Per-pool statistics cost about seven queries plus RPC reads each (a list of 50 pools: ~2.5 s), and a list or a live refresh asks for the same pools
  // again and again: fresh for 10 s, then served at once for up to 5 minutes while one background refresh recomputes them.
  const MAX_LAST_GOOD_TVL_ENTRIES = 5_000;
  const lastGoodPoolTvl = new Map<string, { tvlUsd: string; computedAt: number }>();
  const poolStatsMemo = swrMemo(async (_key: string, arg: { key: PoolKey; displayedToken: string; createdTimestamp: number | null }) => {
    const remembered = lastGoodPoolTvl.get(_key);
    const previousTvlUsd = remembered && Date.now() - remembered.computedAt <= 300_000 ? remembered.tvlUsd : null;
    let previousTvlUsed = false;
    const stats = await readPoolStats(pool, arg.key, arg.displayedToken, Math.floor(Date.now() / 1000), {
      rpcClient: clientFor(arg.key.chainId), createdTimestamp: arg.createdTimestamp, previousTvlUsd, onPreviousTvlUsed: () => { previousTvlUsed = true; },
    });
    if (stats.tvlUsd !== null && !previousTvlUsed) {
      if (lastGoodPoolTvl.size >= MAX_LAST_GOOD_TVL_ENTRIES && !lastGoodPoolTvl.has(_key)) {
        const oldest = lastGoodPoolTvl.keys().next().value;
        if (oldest !== undefined) lastGoodPoolTvl.delete(oldest);
      }
      lastGoodPoolTvl.set(_key, { tvlUsd: stats.tvlUsd, computedAt: Date.now() });
    }
    if (remembered && Date.now() - remembered.computedAt > 300_000) lastGoodPoolTvl.delete(_key);
    return stats;
  }, 10_000, 300_000);
  // A swap in a pool changes its figures: drop its cached statistics so the refetch the swap triggers in the browser sees them,
  // at most once a second per pool (a busy pool is not recomputed on every swap).
  events?.subscribe((event) => {
    if (event.type === 'coverage.changed') {
      supportedProtocolsMemo?.invalidate(() => true, 0);
      poolListCache?.clear();
      return;
    }
    if (event.type === 'launch.changed') {
      if (poolListCache) {
        const token = event.tokenAddress?.toLowerCase();
        for (const [key, entry] of poolListCache) {
          if (entry.chainId !== undefined && entry.chainId !== event.chainId) continue;
          if (entry.tokenAddress === undefined || token === undefined || entry.tokenAddress === token) {
            poolListCache.delete(key);
          }
        }
      }
      return;
    }
    if (event.type !== 'pool.changed') return;
    if (poolListCache) {
      const tokens = event.poolTokens?.length ? new Set(event.poolTokens.map((t) => t.toLowerCase())) : null;
      for (const [key, entry] of poolListCache) {
        if (entry.chainId !== undefined && entry.chainId !== event.chainId) continue;
        if (entry.tokenAddress === undefined || tokens === null || tokens.has(entry.tokenAddress)) {
          poolListCache.delete(key);
        }
      }
    }
    if (!event.poolId) return;
    const marker = `:${event.poolId.toLowerCase()}:`;
    // Its history charts too (the sync's announcement and the candle worker's, which arrives once the buckets are rebuilt).
    // Liquidity and depth are read from the chain at the latest block, so a swap moves the price they show: drop the cached read (at most once a second).
    poolLiquidityMemo.invalidate((key) => key.startsWith(`${event.chainId}:`) && key.endsWith(`:${event.poolId!.toLowerCase()}`), 1_000);
    poolHistoryMemo.invalidate((key) => key.startsWith(`${event.chainId}:`) && key.toLowerCase().includes(marker), 0);
    poolStatsMemo.invalidate((key) => key.startsWith(`${event.chainId}:`) && key.toLowerCase().includes(marker), 0);
    volume30d.invalidate((key) => key.startsWith(`${event.chainId}:`) && key.toLowerCase().includes(marker), 0);
  });
  async function toSummary(row: Row, token?: string): Promise<PoolSummary> {
    // A pool of a launched token is read from that token's side (its price, FDV, and the quote it is valued against), not by address order.
    const displayedToken = token ?? row.launch_token_address ?? row.currency0;
    const key: PoolKey = { chainId: Number(row.chain_id), protocol: row.protocol, poolId: row.pool_id };
    const chainClient = clientFor(key.chainId);
    const createdAtPromise = createdTimestamp(key.chainId, String(row.block_number));
    // Start metadata and decimals reads immediately in parallel with createdTimestamp (an RPC getBlock call).
    const [createdAt, stats, volume30dUsd, currency0Metadata, currency1Metadata, currency0Decimals, currency1Decimals] = await Promise.all([
      createdAtPromise,
      createdAtPromise.then((created) => poolStatsMemo(`${key.chainId}:${key.protocol}:${key.poolId}:${displayedToken}`,
        { key, displayedToken, createdTimestamp: created })),
      createdAtPromise.then((created) => volume30d(`${key.chainId}:${key.protocol}:${key.poolId}:30d`,
        { key, createdBlock: String(row.block_number), createdTimestamp: created })),
      currencyMetadata(key.chainId, row.currency0),
      currencyMetadata(key.chainId, row.currency1),
      assetDecimals(chainClient, row.currency0, { pool, chainId: key.chainId }),
      assetDecimals(chainClient, row.currency1, { pool, chainId: key.chainId }),
    ]);
    return { chainId: key.chainId, protocol: key.protocol, poolId: key.poolId,
      currency0: row.currency0, currency1: row.currency1, displayedToken, fee: Number(row.fee),
      currency0Symbol: currency0Metadata.symbol, currency0Name: currency0Metadata.name, currency0LogoUri: currency0Metadata.logoUri,
      currency0Decimals,
      currency1Symbol: currency1Metadata.symbol, currency1Name: currency1Metadata.name, currency1LogoUri: currency1Metadata.logoUri,
      currency1Decimals,
      tickSpacing: Number(row.tick_spacing), hooks: row.hooks, createdBlock: String(row.block_number),
      createdTimestamp: createdAt,
      ponsDesignated: row.pons_designated, launchTokenAddress: row.launch_token_address, volume30dUsd, ...stats };
  }
  const selectBase = `SELECT p.chain_id,p.protocol,p.pool_id,p.currency0,p.currency1,p.fee,p.tick_spacing,p.hooks,
    p.block_number,p.log_index,
    (SELECT l.token_address FROM launches l WHERE l.chain_id=p.chain_id
      AND l.token_address IN (p.currency0,p.currency1)
      ORDER BY CASE WHEN l.token_address=p.currency0 THEN 0 ELSE 1 END LIMIT 1) AS launch_token_address,
    EXISTS (SELECT 1 FROM venues v WHERE v.chain_id=p.chain_id AND v.kind IN ('v4_pool','v3_pool')
      AND v.ref=p.pool_id AND v.official=true) AS pons_designated`;
  const selectNoTvl = `${selectBase}, '-1'::text AS sort_tvl_usd FROM pool_catalog p`;
  const selectWithTvlLateral = `${selectBase},
    COALESCE(latest_tvl.tvl_usd::numeric, -1)::text AS sort_tvl_usd
    FROM pool_catalog p
    LEFT JOIN LATERAL (
      SELECT s.tvl_usd FROM pool_tvl_snapshots s
      WHERE s.chain_id=p.chain_id AND s.protocol=p.protocol AND s.pool_id=p.pool_id AND s.tvl_usd IS NOT NULL
      ORDER BY s.block_number DESC LIMIT 1
    ) latest_tvl ON true`;
  const selectWithTvlHash = `${selectBase},
    COALESCE(latest_tvl.tvl_usd::numeric, -1)::text AS sort_tvl_usd
    FROM pool_catalog p
    LEFT JOIN (
      SELECT DISTINCT ON (chain_id, protocol, pool_id) chain_id, protocol, pool_id, tvl_usd
      FROM pool_tvl_snapshots
      WHERE tvl_usd IS NOT NULL
      ORDER BY chain_id, protocol, pool_id, block_number DESC
    ) latest_tvl ON latest_tvl.chain_id=p.chain_id AND latest_tvl.protocol=p.protocol AND latest_tvl.pool_id=p.pool_id`;
  async function computeListPools(query: PoolListQuery): Promise<PoolPage> {
      if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 100) throw new Error('Invalid pool limit');
      const supported = await supportedProtocols(query.chainId);
      if (query.protocol && !supported.includes(query.protocol)) throw new Error('Unsupported pool protocol');
      const sort: PoolListSort = query.sort ?? 'tvlUsd';
      const normalizedToken = query.tokenAddress?.toLowerCase();
      const args: unknown[] = [query.chainId ?? null, normalizedToken ?? null, query.protocol ?? null];
      let cursorWhere = '';
      if (query.cursor) {
        if (sort === 'recent') {
          const cursor = decodeRecentCursor(query.cursor);
          args.push(cursor.block.toString(), cursor.log, cursor.chain, cursor.protocol, cursor.poolId);
          cursorWhere = 'AND (p.block_number,p.log_index,p.chain_id,p.protocol,p.pool_id) < ($4::bigint,$5::integer,$6::integer,$7::text,$8::text)';
        } else {
          const cursor = decodeCursor(query.cursor);
          args.push(cursor.tvl, cursor.block.toString(), cursor.log, cursor.chain, cursor.protocol, cursor.poolId);
          cursorWhere = 'AND (COALESCE(latest_tvl.tvl_usd::numeric, -1),p.block_number,p.log_index,p.chain_id,p.protocol,p.pool_id) < ($4::numeric,$5::bigint,$6::integer,$7::integer,$8::text,$9::text)';
        }
      }
      args.push(query.limit + 1);
      const inWindow = onlyInWindowEntities();
      const inWindowJoinSql = inWindow ? 'LEFT JOIN envio_chain_progress ecp ON ecp.chain_id=p.chain_id' : '';
      const inWindowWhereSql = inWindow ? 'AND p.block_number >= COALESCE(ecp.indexed_from_block, 0)' : '';
      const orderBy = sort === 'recent'
        ? 'ORDER BY p.block_number DESC,p.log_index DESC,p.chain_id DESC,p.protocol DESC,p.pool_id DESC'
        : 'ORDER BY COALESCE(latest_tvl.tvl_usd::numeric, -1) DESC,p.block_number DESC,p.log_index DESC,p.chain_id DESC,p.protocol DESC,p.pool_id DESC';
      const selectSql = sort === 'recent'
        ? selectNoTvl
        : (query.tokenAddress ? selectWithTvlLateral : selectWithTvlHash);
      const result = await pool.query(`${selectSql}
        ${inWindowJoinSql}
        WHERE p.verified=true AND ${supportedSourceSql} AND ($1::integer IS NULL OR p.chain_id=$1)
        ${inWindowWhereSql}
        AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM pool_members m WHERE m.chain_id=p.chain_id
          AND m.protocol=p.protocol AND m.pool_id=p.pool_id AND m.token_address=$2))
        AND ($3::text IS NULL OR p.protocol=$3)
        ${query.hideHighFee ? `AND NOT (p.fee >= ${HIGH_FEE_PIPS} AND p.fee < ${DYNAMIC_FEE_FLAG})` : ''}
        ${query.excludeOfficial ? `AND NOT EXISTS (SELECT 1 FROM venues v WHERE v.chain_id=p.chain_id
          AND v.kind IN ('v4_pool','v3_pool') AND v.ref=p.pool_id AND v.official=true)` : ''}
        ${cursorWhere}
        ${orderBy}
        LIMIT $${args.length}`, args);
      const rows = result.rows as Row[];
      const visible = rows.slice(0, query.limit);
      // Each summary makes RPC reads for the current pool state, asset decimals and its creation block.
      // Bound fan-out so one 100-row page does not overwhelm the RPC and turn transient failures into blank fields.
      const items = await mapWithConcurrency(visible, POOL_SUMMARY_CONCURRENCY, (row) => toSummary(row, normalizedToken));
      const nextCursor = rows.length > query.limit && visible.length > 0
        ? (sort === 'recent' ? encodeRecentCursor(visible.at(-1)!) : encodeCursor(visible.at(-1)!))
        : null;
      return { items, nextCursor, supportedProtocols: supported };
  }
  return {
    listPools(query) {
      if (!poolListCache || query.cursor) return computeListPools(query);
      const normalizedToken = query.tokenAddress?.toLowerCase();
      const cacheKey = JSON.stringify([
        query.limit,
        query.chainId ?? null,
        normalizedToken ?? null,
        query.protocol ?? null,
        query.sort ?? 'tvlUsd',
        Boolean(query.excludeOfficial),
        Boolean(query.hideHighFee),
      ]);
      const hit = poolListCache.get(cacheKey);
      if (hit && Date.now() - hit.at < POOL_LIST_CACHE_TTL_MS) return hit.value;
      const value = computeListPools(query);
      if (!poolListCache.has(cacheKey) && poolListCache.size >= MAX_POOL_LIST_CACHE_ENTRIES) {
        const now = Date.now();
        for (const [k, entry] of poolListCache) {
          if (now - entry.at >= POOL_LIST_CACHE_TTL_MS) poolListCache.delete(k);
        }
        if (poolListCache.size >= MAX_POOL_LIST_CACHE_ENTRIES) {
          const oldest = poolListCache.keys().next().value;
          if (oldest !== undefined) poolListCache.delete(oldest);
        }
      }
      poolListCache.set(cacheKey, { at: Date.now(), chainId: query.chainId, tokenAddress: normalizedToken, value });
      value.catch(() => { if (poolListCache.get(cacheKey)?.value === value) poolListCache.delete(cacheKey); });
      return value;
    },
    async getPool(key, displayedToken) {
      const result = await pool.query(`${selectNoTvl} WHERE p.chain_id=$1 AND p.protocol=$2 AND p.pool_id=$3 AND p.verified=true
        AND ${supportedSourceSql}`,
        [key.chainId, key.protocol, key.poolId.toLowerCase()]);
      const row = result.rows[0] as Row | undefined;
      if (!row || (displayedToken && displayedToken !== row.currency0 && displayedToken !== row.currency1)) return null;
      return toSummary(row, displayedToken);
    },
    async resolvePoolSide(key, displayedToken) {
      const result = await pool.query(`SELECT p.currency0,p.currency1,
        (SELECT l.token_address FROM launches l WHERE l.chain_id=p.chain_id
          AND l.token_address IN (p.currency0,p.currency1)
          ORDER BY CASE WHEN l.token_address=p.currency0 THEN 0 ELSE 1 END LIMIT 1) AS launch_token_address
        FROM pool_catalog p
        WHERE p.chain_id=$1 AND p.protocol=$2 AND p.pool_id=$3 AND p.verified=true AND ${supportedSourceSql}`,
      [key.chainId, key.protocol, key.poolId.toLowerCase()]);
      const row = result.rows[0] as { currency0: string; currency1: string; launch_token_address: string | null } | undefined;
      if (!row) return null;
      if (displayedToken && displayedToken !== row.currency0 && displayedToken !== row.currency1) return null;
      return displayedToken ?? row.launch_token_address ?? row.currency0;
    },
    listPoolTrades: (key, token, query) => readPoolTrades(pool, key, token, { ...query, rpcClient: clientFor(key.chainId) }),
    listPoolCandles: (key, token, interval, before) => readPoolCandles(pool, key, token, interval, before, { rpcClient: clientFor(key.chainId) }),
    // Without an RPC client this is left out, so the route answers 503 (unavailable) instead of a misleading 404.
    ...(hasLiveRpc(rpcClient) ? { getPoolLiquidity: (key: PoolKey) => poolLiquidityMemo(`${key.chainId}:${key.protocol}:${key.poolId.toLowerCase()}`, key) } : {}),
    listPoolHistory: (key, window) => poolHistoryMemo(`${key.chainId}:${key.protocol}:${key.poolId}:${window.intervalSeconds}:${window.buckets}`,
      { key, window }),
  };
}
