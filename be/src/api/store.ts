import type { Pool } from 'pg';
import { formatUnits, type Address, type Hash } from 'viem';
import { hasLiveRpc, resolveChainClient, type RpcClientProvider } from '../chains/clients.js';
import { DEFAULT_CHAIN_ID, getChainConfig } from '../chains/registry.js';
import type { Trade } from '../domain/types.js';
import { getAllFactorySources, getBaseSourceIds, getLaunchpadSourcePlatform, getV4SourceIdPrefixes } from '../launchpads/registry.js';
import { readLaunchParityCoverage } from '../coverage/repairRanges.js';
import { launchCoverageSql, readSafeHead } from '../coverage/launchCoverageSql.js';
import { formatPriceRational, multiplyRationalByUsd, parseRawBigInt } from '../market/price.js';
import { buildOfficialCandles, computePriceChange } from '../market/aggregate.js';
import { read52WeekHighLowFromCandles, read52WeekHighLowUsd } from '../market/candleStats.js';
import { readUsdPrice, type UsdPriceClient } from '../market/usdPricing.js';
import { isAggregatorBackfillableFeed, resolveVerifiedFeed } from '../market/quotePricing/feedRegistry.js';
import { valueTradesUsdBatch } from '../market/quotePricing/tradeValuation.js';
import { enqueueRoundBackfillJob } from '../market/quotePricing/priceJobStore.js';
import { assetDecimals } from '../pools/stats.js';
import { poolTradeSide } from '../pools/valuation.js';
import { USD_TRADE_SPOT_PRICE_SQL, USD_TRADE_VOLUME_SQL } from '../charts/usdCandleRollup.js';
import { createTokenMetadataResolver } from '../pools/tokenMetadata.js';
import { getQuoteFeedRegistryForChain } from '../market/quoteFeedRegistry.js';
import { decodeVolumeCursor, encodeVolumeCursor } from './volumeCursor.js';
import { readVolumeRankingPage } from '../market/launchVolume/ranking.js';
import { assertVolumeRankingAvailable } from '../market/launchVolume/state.js';
import { computeFdvUsd, readSupplyInfo, type TokenSupplyInfo } from '../market/tokenStats.js';
import { intervalTtlMemo } from '../charts/intervalMemo.js';
import { isRollupBackfilled } from '../charts/rollupState.js';
import { ttlMemo } from './ttlMemo.js';
import type { ApiEventBus } from './events.js';
import { withLaunchListCache } from './listCache.js';
import { readLaunchStatsSnapshots } from './launchStatsStore.js';
import { readLaunchHistory } from '../market/launchHistory.js';
import { readCurveDepthAnswer } from '../pools/curveDepth.js';
import { readCurrentTvl, NULL_TVL, type TvlFields } from '../market/tvlStats.js';
import type { VenueAmountInput } from '../market/tvlReserves.js';
import { readVenueSpotPrice } from '../market/venueSpotPrice.js';
import { mapWithConcurrency } from '../indexer/concurrency.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { readMetricRankingPage } from './metricRanking.js';
import { readConfirmedSourceBlock, STREAM_ORDER } from '../envioSync/incrementalSync.js';
import { readRepairState } from '../envioSync/incrementalRepair.js';
import type { ApiDeps, CandleResponse, CurveSummary, UsdCandleResponse, IncrementalSyncCoverage, LaunchDetail, LaunchListQuery, GlobalTransactionQuery, GlobalTransactionResponse, LaunchSummary, ListQuery, Page, TradeResponse, TransactionResponse } from './server.js';

type Row = Record<string, unknown>;

function string(value: unknown): string { return String(value); }
function number(value: unknown): number { return Number(value); }
function nullableString(value: unknown): string | null { return value === null || value === undefined ? null : String(value); }
function nullableNumber(value: unknown): number | null { return value === null || value === undefined ? null : Number(value); }
function decimalString(value: unknown): string | null {
  const text = nullableString(value);
  return text === null ? null : text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

function summary(row: Row, complete: boolean, stats: StatsFields, statsComputedAt: string | null = null): LaunchSummary {
  const coverageStatus = complete ? 'caught_up' : 'backfilling';
  return {
    chainId: number(row.chain_id), tokenAddress: string(row.token_address), name: nullableString(row.name), symbol: nullableString(row.symbol),
    platform: string(row.platform), protocolVersion: string(row.protocol_version),
    quoteAsset: { address: string(row.quote_asset_address), symbol: nullableString(row.quote_asset_symbol), decimals: nullableNumber(row.quote_asset_decimals) },
    lifecycleStatus: string(row.lifecycle_status),
    tokenDecimals: nullableNumber(row.token_decimals),
    officialVolume24h: complete && row.official_volume_raw !== undefined && row.quote_asset_decimals !== null
      ? formatUnits(BigInt(string(row.official_volume_raw)), number(row.quote_asset_decimals)) : null,
    coverageStatus,
    statsComputedAt,
    logoUri: row.logo_uri === null || row.logo_uri === undefined ? null : string(row.logo_uri),
    websiteUrl: row.website_url === null || row.website_url === undefined ? null : string(row.website_url),
    twitterUrl: row.twitter_url === null || row.twitter_url === undefined ? null : string(row.twitter_url),
    launchTimestamp: row.launch_timestamp === null || row.launch_timestamp === undefined ? null : string(row.launch_timestamp),
    // Only sort=volume24hUsd computes these (listLaunchesByVolume overrides them on its own
    // returned items) — every other path (recency list, getLaunch) stays honestly null rather
    // than paying for a global-ranking-shaped computation it doesn't need.
    officialVolume24hUsd: null, officialVolume24hUsdApprox: false, officialVolume24hUsdAsOf: null,
    ...stats,
  };
}

export interface StatsFields extends TvlFields { fdvUsd: string | null; marketCapUsd: string | null; priceUsd: string | null; week52High: string | null; week52Low: string | null;
  week52HighUsd: string | null; week52LowUsd: string | null; change1h: string | null; change1d: string | null }
const NULL_STATS: StatsFields = { fdvUsd: null, marketCapUsd: null, priceUsd: null, week52High: null, week52Low: null, week52HighUsd: null, week52LowUsd: null, change1h: null, change1d: null, ...NULL_TVL };

// The launch page recomputes these per request; the RPC answers change on the scale of minutes, and
// the page is re-fetched on every visit, so a short per-(pool, client) cache keeps repeat loads fast.
const CHAIN_READ_TTL_MS = 60_000;
const USD_PRICE_TTL_MS = 15_000;
const SUPPLY_READ_TTL_MS = 300_000;
// An announced change drops cached history only if it was computed this long ago: a second announcement shortly after the first
// (the sync's, then the candle worker's) must still be able to replace an answer that was computed from the not yet rebuilt buckets.
const usdPriceMemos = new WeakMap<Pool, WeakMap<UsdPriceClient, ReturnType<typeof ttlMemo<string, Awaited<ReturnType<typeof readUsdPrice>>>>>>();
const supplyInfoMemos = new WeakMap<UsdPriceClient, ReturnType<typeof ttlMemo<string, TokenSupplyInfo | null>>>();
const TRANSIENT_TVL_REASONS = new Set(['rpc_behind_launch', 'chain_read_failed', 'quote_price_read_failed', 'onchain_read_failed']);

function cachedUsdPrice(pool: Pool, client: UsdPriceClient, chainId: number, quoteAssetAddress: string) {
  let byClient = usdPriceMemos.get(pool);
  if (!byClient) { byClient = new WeakMap(); usdPriceMemos.set(pool, byClient); }
  let memo = byClient.get(client);
  if (!memo) {
    memo = ttlMemo(
      (key: string) => { const [chain, quote] = key.split(':'); return readUsdPrice(pool, client, Number(chain), quote!); },
      USD_PRICE_TTL_MS,
      Date.now,
      { shouldCache: (v) => v !== null },
    );
    byClient.set(client, memo);
  }
  return memo(`${chainId}:${quoteAssetAddress}`);
}
// The quote asset's own USD price for the launch detail. Unlike priceUsd it does not depend on the
// launch's coverage. A feed or RPC failure must never fail the whole detail request.
async function readQuotePriceUsd(pool: Pool, client: UsdPriceClient | undefined, chainId: number, quoteAssetAddress: string): Promise<string | null> {
  if (!client) return null;
  try {
    const price = await cachedUsdPrice(pool, client, chainId, quoteAssetAddress);
    return price ? String(price.priceUsd) : null;
  } catch {
    return null;
  }
}
const tvlMemos = new WeakMap<Pool, WeakMap<UsdPriceClient, ReturnType<typeof ttlMemo<string, TvlFields, Row>>>>();
function cachedTvl(pool: Pool, client: UsdPriceClient, row: Row): Promise<TvlFields> {
  let byClient = tvlMemos.get(pool);
  if (!byClient) { byClient = new WeakMap(); tvlMemos.set(pool, byClient); }
  let memo = byClient.get(client);
  if (!memo) {
    memo = ttlMemo(
      (_key: string, launchRow: Row) => computeTvl(pool, client, launchRow),
      CHAIN_READ_TTL_MS,
      Date.now,
      { shouldCache: (v) => !TRANSIENT_TVL_REASONS.has(v.tvlUnavailableReason ?? '') },
    );
    byClient.set(client, memo);
  }
  return memo(`${number(row.chain_id)}:${string(row.token_address)}`, row);
}
function cachedSupplyInfo(client: UsdPriceClient, tokenAddress: string) {
  let memo = supplyInfoMemos.get(client);
  if (!memo) {
    memo = ttlMemo((token: string) => readSupplyInfo(client, token as Address), SUPPLY_READ_TTL_MS, Date.now, { shouldCache: (v) => v !== null });
    supplyInfoMemos.set(client, memo);
  }
  return memo(tokenAddress);
}

function parseDecimalToScaledBigInt(value: string): { value: bigint; scale: number } | null {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const dot = trimmed.indexOf('.');
  const scale = dot === -1 ? 0 : trimmed.length - dot - 1;
  const digits = dot === -1 ? trimmed : trimmed.slice(0, dot) + trimmed.slice(dot + 1);
  return { value: BigInt(digits), scale };
}

function rescaleLiveUsdMetric(storedMetric: string | null, storedPrice: string | null, livePrice: string): string | null {
  if (storedMetric === null || storedPrice === null) return storedMetric;
  const m = parseDecimalToScaledBigInt(storedMetric);
  const p0 = parseDecimalToScaledBigInt(storedPrice);
  const p1 = parseDecimalToScaledBigInt(livePrice);
  if (!m || !p0 || !p1 || p0.value <= 0n || p1.value <= 0n) return storedMetric;
  const num = m.value * p1.value * 10n ** BigInt(p0.scale);
  const den = p0.value * 10n ** BigInt(m.scale + p1.scale);
  return formatPriceRational(num, den, 12);
}

// Stored figures were computed while coverage was complete; coverage can lapse later, so the read
// applies the same rule as computeStats: FDV, extrema, and changes are withheld, TVL is kept.
function statsForCoverage(stored: StatsFields | undefined): StatsFields {
  if (!stored) return NULL_STATS;
  // A row stored before a field existed reads that field as unavailable (null), never undefined.
  return { ...NULL_STATS, ...stored };
}

// The launch's current official venue: the curve until sweep, then its verified pool. Null when it has none the readers understand.
// A V4 venue's fee, tick spacing, and hook come from the launch when it knows them, otherwise from the verified pool catalog row.
async function currentOfficialVenue(pool: Pool, row: Row): Promise<{ kind: VenueAmountInput['kind']; ref: string; effectiveFromBlock: bigint; v4PoolFee: number | null; v4TickSpacing: number | null; v4Hooks: string | null } | null> {
  const venueResult = await pool.query(`SELECT v.kind, v.ref, v.effective_from_block, c.fee AS catalog_fee, c.tick_spacing AS catalog_tick_spacing, c.hooks AS catalog_hooks
    FROM venues v LEFT JOIN pool_catalog c ON v.kind = 'v4_pool' AND c.chain_id = v.chain_id AND c.protocol = 'uniswap_v4'
      AND c.pool_id = lower(v.ref) AND c.verified = true
    WHERE v.chain_id = $1 AND v.token_address = $2 AND v.official = true AND v.effective_to_block IS NULL
    ORDER BY v.effective_from_block DESC, v.effective_from_log_index DESC LIMIT 1`,
  [number(row.chain_id), string(row.token_address)]);
  const current = venueResult.rows[0] as Row | undefined;
  const kind = current?.kind;
  if (!current || !(kind === 'curve' || kind === 'v3_pool' || kind === 'v4_pool')) return null;
  const launchFee = row.v4_pool_fee === null || row.v4_pool_fee === undefined ? null : number(row.v4_pool_fee);
  const launchSpacing = row.v4_tick_spacing === null || row.v4_tick_spacing === undefined ? null : number(row.v4_tick_spacing);
  return { kind: kind as VenueAmountInput['kind'], ref: string(current.ref),
    effectiveFromBlock: BigInt(string(current.effective_from_block)),
    v4PoolFee: launchFee ?? (current.catalog_fee === null ? null : number(current.catalog_fee)),
    v4TickSpacing: launchSpacing ?? (current.catalog_tick_spacing === null ? null : number(current.catalog_tick_spacing)),
    v4Hooks: nullableString(row.v4_hooks) ?? nullableString(current.catalog_hooks) };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function minBlockForLaunchVenue(row: Row, venue: { effectiveFromBlock: bigint } | null): bigint | null {
  const launchBlock = row.launch_block !== undefined && row.launch_block !== null ? BigInt(string(row.launch_block)) : null;
  const venueBlock = venue?.effectiveFromBlock ?? null;
  if (launchBlock !== null && venueBlock !== null) return venueBlock > launchBlock ? venueBlock : launchBlock;
  return venueBlock ?? launchBlock;
}

// For a launch with no priced trade yet: its price is still defined by the official venue's own state (initial reserves or pool price).
async function computeVenueSpotPrice(pool: Pool, rpcClient: UsdPriceClient, row: Row): Promise<{ numerator: bigint; denominator: bigint } | null> {
  if (row.token_decimals === null || row.quote_asset_decimals === null || !rpcClient.getBlockNumber) return null;
  try {
    const [venue, blockNumber] = await Promise.all([currentOfficialVenue(pool, row), rpcClient.getBlockNumber()]);
    if (!venue) return null;
    const minBlock = minBlockForLaunchVenue(row, venue);
    if (minBlock !== null && blockNumber < minBlock) return null;
    return await readVenueSpotPrice(rpcClient as never, { ...venue, chainId: number(row.chain_id), platform: string(row.platform),
      protocolVersion: string(row.protocol_version),
      token: string(row.token_address), quote: string(row.quote_asset_address),
      blockNumber, tokenDecimals: number(row.token_decimals), quoteDecimals: number(row.quote_asset_decimals) });
  } catch { return null; }
}
const spotMemos = new WeakMap<UsdPriceClient, ReturnType<typeof ttlMemo<string, { numerator: bigint; denominator: bigint } | null, { pool: Pool; row: Row }>>>();
function cachedVenueSpotPrice(pool: Pool, client: UsdPriceClient, row: Row) {
  let memo = spotMemos.get(client);
  if (!memo) {
    memo = ttlMemo((_key: string, arg: { pool: Pool; row: Row }) => computeVenueSpotPrice(arg.pool, client, arg.row), CHAIN_READ_TTL_MS, Date.now, { shouldCache: (v) => v !== null });
    spotMemos.set(client, memo);
  }
  return memo(`${number(row.chain_id)}:${string(row.token_address)}`, { pool, row });
}

async function computeTvl(pool: Pool, rpcClient: UsdPriceClient, row: Row): Promise<TvlFields> {
  if (row.token_decimals === null || row.quote_asset_decimals === null) {
    // A near-realtime-synced launch awaiting core-metadata enrichment — no fabricated decimals.
    return { ...NULL_TVL, tvlUnavailableReason: 'decimals_unknown' };
  }
  try {
    const venue = await currentOfficialVenue(pool, row);
    const minBlockNumber = minBlockForLaunchVenue(row, venue);
    return await readCurrentTvl(pool, rpcClient, { chainId: number(row.chain_id), platform: string(row.platform),
      token: string(row.token_address),
      quote: string(row.quote_asset_address), tokenDecimals: number(row.token_decimals),
      quoteDecimals: number(row.quote_asset_decimals), protocolVersion: string(row.protocol_version),
      factory: string(row.factory_address), lifecycleStatus: string(row.lifecycle_status),
      venue: venue && { kind: venue.kind, ref: venue.ref },
      v4PoolFee: venue?.v4PoolFee ?? null, v4TickSpacing: venue?.v4TickSpacing ?? null, v4Hooks: venue?.v4Hooks ?? null,
      minBlockNumber });
  } catch { return { ...NULL_TVL, tvlUnavailableReason: 'onchain_read_failed' }; }
}

// TVL reads current chain state independently of historical trade coverage. FDV and 52W extrema
// retain their existing coverage gate. An RPC error in either path cannot erase the other.
export async function computeStats(pool: Pool, rpcClient: UsdPriceClient | undefined, row: Row,
  complete: boolean, options: { freshTvl?: boolean; hintsOut?: { preserveWeek52Quote?: boolean; preserveWeek52Usd?: boolean } } = {}): Promise<StatsFields> {
  // Started now so the TVL reads run alongside the price and supply reads below, not after them.
  // Live trade recomputations pass freshTvl: true so a 60s in-memory cache never masks the just-landed trade.
  const tvlPromise = rpcClient
    ? (options.freshTvl ? computeTvl(pool, rpcClient, row) : cachedTvl(pool, rpcClient, row))
    : Promise.resolve(NULL_TVL);
  // The latest indexed trade and the 52-week range cannot be presented as current/complete
  // while an official source is behind the safe head. Match priceQuote's coverage rule.
  if (!rpcClient || !complete) return { ...NULL_STATS, ...(await tvlPromise) };
  try {
    const [usdPrice, supplyInfo, priceResult] = await Promise.all([
      cachedUsdPrice(pool, rpcClient, number(row.chain_id), string(row.quote_asset_address)),
      cachedSupplyInfo(rpcClient, string(row.token_address)),
      pool.query(`SELECT t.price_numerator_raw, t.price_denominator_raw FROM trades t JOIN venues v ON v.id = t.venue_id
        WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true
          AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0
        ORDER BY t.block_number DESC, t.log_index DESC LIMIT 1`, [number(row.chain_id), string(row.token_address)]),
    ]);
    const priceRow = priceResult.rows[0] as Row | undefined;
    // Until the first priced trade, the price is what the official venue's own state says (the curve's initial reserves, a pool's price).
    const venuePrice = priceRow ? { numerator: parseRawBigInt(priceRow.price_numerator_raw), denominator: parseRawBigInt(priceRow.price_denominator_raw) }
      : await cachedVenueSpotPrice(pool, rpcClient, row);
    const fdvUsd = supplyInfo !== null && row.token_decimals !== null
      ? computeFdvUsd(supplyInfo.totalSupply, number(row.token_decimals), venuePrice?.numerator ?? null, venuePrice?.denominator ?? null,
        usdPrice?.priceUsd ?? null) : null;
    const marketCapUsd = supplyInfo !== null && row.token_decimals !== null
      ? computeFdvUsd(supplyInfo.circulatingSupply, number(row.token_decimals), venuePrice?.numerator ?? null, venuePrice?.denominator ?? null,
        usdPrice?.priceUsd ?? null) : null;
    // Exact BigInt rational * quote USD price, formatted as a plain decimal string (no scientific notation).
    const priceUsd = venuePrice && usdPrice
      ? multiplyRationalByUsd(venuePrice.numerator, venuePrice.denominator, usdPrice.priceUsd)
      : null;

    const nowSeconds = Math.floor(Date.now() / 1000);
    const usdExtrema = await read52WeekHighLowUsd(pool, number(row.chain_id), string(row.token_address), nowSeconds);
    if (usdExtrema.dirty && options.hintsOut) options.hintsOut.preserveWeek52Usd = true;
    const cacheReady = (await pool.query('SELECT backfill_complete FROM candle_cache_state WHERE id = 1')).rows[0]?.backfill_complete === true;
    let high: string | null;
    let low: string | null;
    // A price change needs four prices, not the day's trades (26,000 rows for the busiest token, read on every recompute): the latest, the latest at or before an
    // hour ago, the last one before the day began (the baseline of the 1D change) and the first one inside the day (what a venue younger than the window is
    // measured from). computePriceChange picks among them exactly as it did from the whole list.
    const since1d = nowSeconds - 86_400;
    const floor52w = nowSeconds - 52 * 7 * 86_400;
    const pricedPoint = (condition: string, order: 'ASC' | 'DESC', args: unknown[]) => pool.query(`SELECT t.price_numerator_raw, t.price_denominator_raw, t.timestamp
        FROM trades t JOIN venues v ON v.id = t.venue_id
        WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true AND ${condition}
          AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0
        ORDER BY t.timestamp ${order}, t.block_number ${order}, t.log_index ${order} LIMIT 1`,
    [number(row.chain_id), string(row.token_address), ...args]);
    const [baseline, firstInDay, atHourAgo, latestPriced] = await Promise.all([
      pricedPoint('t.timestamp < $3 AND t.timestamp >= $4', 'DESC', [since1d, floor52w]),
      pricedPoint('t.timestamp >= $3 AND t.timestamp <= $4', 'ASC', [since1d, nowSeconds]),
      pricedPoint('t.timestamp <= $3 AND t.timestamp >= $4', 'DESC', [nowSeconds - 3_600, floor52w]),
      pricedPoint('t.timestamp <= $3 AND t.timestamp >= $4', 'DESC', [nowSeconds, floor52w]),
    ]);
    const formatTradePrice = (r: Row) => formatPriceRational(parseRawBigInt(r.price_numerator_raw), parseRawBigInt(r.price_denominator_raw), 18);
    const pricedTrades = [...new Map([...baseline.rows, ...firstInDay.rows, ...atHourAgo.rows, ...latestPriced.rows]
      .map((r: Row) => ({ timestamp: number(r.timestamp), price: formatTradePrice(r) }))
      .map((point) => [`${point.timestamp}:${point.price}`, point] as const)).values()];
    if (cacheReady) {
      const extrema = await read52WeekHighLowFromCandles(pool, number(row.chain_id), string(row.token_address), nowSeconds);
      if (extrema.dirty && options.hintsOut) options.hintsOut.preserveWeek52Quote = true;
      high = extrema.complete ? extrema.high : null;
      low = extrema.complete ? extrema.low : null;
    } else {
      // Until the historical candle backfill has run (a fresh database never runs it: it costs hours), the extremes are the single highest and lowest
      // priced trade of the 52 weeks, found by the database; reading every trade of a busy launch into memory took 8 s per launch.
      const extremeTrade = (direction: 'DESC' | 'ASC') => pool.query(`SELECT t.price_numerator_raw, t.price_denominator_raw
        FROM trades t JOIN venues v ON v.id = t.venue_id
        WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true AND t.timestamp >= $3
          AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0
        ORDER BY t.price_numerator_raw::float8 / NULLIF(t.price_denominator_raw::float8, 0) ${direction} NULLS LAST LIMIT 1`,
      [number(row.chain_id), string(row.token_address), nowSeconds - 52 * 7 * 86_400]);
      const [highRow, lowRow] = await Promise.all([extremeTrade('DESC'), extremeTrade('ASC')]);
      high = highRow.rows[0] ? formatTradePrice(highRow.rows[0] as Row) : null;
      low = lowRow.rows[0] ? formatTradePrice(lowRow.rows[0] as Row) : null;
    }
    const launchTimestamp = nullableNumber(row.launch_timestamp);
    let change1h = computePriceChange(pricedTrades, nowSeconds, 3600, launchTimestamp);
    let change1d = computePriceChange(pricedTrades, nowSeconds, 86400, launchTimestamp);
    // With complete coverage and no official trade at all (not merely unpriced ones) the price has not moved: 0, not unknown.
    if (pricedTrades.length === 0 && (change1h === null || change1d === null)) {
      const anyTrade = await pool.query(`SELECT 1 FROM trades t JOIN venues v ON v.id = t.venue_id
        WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true LIMIT 1`, [number(row.chain_id), string(row.token_address)]);
      if (anyTrade.rowCount === 0) { change1h ??= '0'; change1d ??= '0'; }
    }

    return { fdvUsd, marketCapUsd, priceUsd, week52High: high, week52Low: low,
      week52HighUsd: usdExtrema.complete ? usdExtrema.high : null, week52LowUsd: usdExtrema.complete ? usdExtrema.low : null, change1h, change1d, ...(await tvlPromise) };
  } catch {
    return { ...NULL_STATS, ...(await tvlPromise) };
  }
}

function page<T>(rows: readonly Row[], limit: number, map: (row: Row, index: number) => T): Page<T> {
  const included = rows.slice(0, limit);
  const last = included.at(-1);
  return { items: included.map(map), nextCursor: rows.length > limit && last ? encodeCursor({
    blockNumber: BigInt(string(last.block_number)), txHash: string(last.tx_hash), logIndex: number(last.log_index),
  }) : null };
}

export function createApiStore(pool: Pool, rpcClient?: RpcClientProvider, events?: ApiEventBus): ApiDeps['data'] {
  const seenClients = new Set<UsdPriceClient>();
  const clientFor = (chainId: number): UsdPriceClient | undefined => {
    const client = resolveChainClient(rpcClient, chainId);
    if (client) seenClients.add(client);
    return client;
  };
  const quoteResolversByChain = new Map<number, ReturnType<typeof createTokenMetadataResolver>>();
  const quoteMetadataResolverFor = (chainId: number) => {
    let resolver = quoteResolversByChain.get(chainId);
    if (!resolver) {
      const client = clientFor(chainId);
      if (!client) return undefined;
      resolver = createTokenMetadataResolver(client, getQuoteFeedRegistryForChain(chainId));
      quoteResolversByChain.set(chainId, resolver);
    }
    return resolver;
  };
  const singleChainFilter = (chainId: number | number[] | undefined): number | null => {
    if (chainId === undefined) return null;
    const flat = [chainId].flat();
    return flat.length === 1 ? flat[0]! : null;
  };
  // Reading the curve's state costs a few RPC calls; a minute of reuse per launch is plenty for a current-state chart.
  const curveDepthMemo = ttlMemo((_key: string, arg: { chainId: number; tokenAddress: string }) => {
    const client = clientFor(arg.chainId);
    if (!client?.getBlockNumber) return Promise.resolve(null);
    return readCurveDepthAnswer(pool, client as never, arg);
  }, 60_000, Date.now, { shouldCache: (v) => v !== null });
  const launchHistoryMemo = intervalTtlMemo(
    async (_key: string, arg: { chainId: number; tokenAddress: string; window: { intervalSeconds: number; buckets: number; venueKind?: string } }) => {
      const head = await safeHead(arg.chainId);
      // A volume/TVL chart is a record of trades: it needs the official venues' trade streams covered (Envio up to the point the fast lane took over,
      // then the lane), not the factory or lifecycle source. Those two only matter for a launch that graduated inside Envio's lag, and waiting on them
      // left every trade-free bucket "unavailable" for as long as Envio trailed the head. Other pools' own coverage is still checked per pool.
      const launch = (await pool.query(`SELECT ${launchCoverageSql(3, { tradesOnly: true })} AS launch_coverage_complete
        FROM launches l WHERE l.chain_id = $1 AND l.token_address = $2 LIMIT 1`,
      [arg.chainId, arg.tokenAddress.toLowerCase(), head?.toString() ?? null])).rows[0] as Row | undefined;
      if (!launch) return null;
      return readLaunchHistory(pool, { chainId: arg.chainId, tokenAddress: arg.tokenAddress, ...arg.window, asOf: Math.floor(Date.now() / 1000),
        complete: Boolean(launch.launch_coverage_complete), rpcClient: clientFor(arg.chainId) });
    },
    (arg) => arg.window.intervalSeconds,
    { shouldCache: (v) => v !== null });
  // GREATEST(a, b) ignores a NULL operand (returning the other) unless both are NULL — exactly the
  // "use whichever source has a reading, prefer the more current one" behavior needed here.
  // observed_blocks is only ever written by the RPC-scan indexer; envio_chain_progress mirrors
  // Envio's own chain head (be/src/envioSync/syncAll.ts's runAllSyncsOnce, 'real' target only) — once
  // the RPC-scan indexer stops at cutover, observed_blocks freezes, and without this, every source's
  // coverage would be judged against that stale value forever (final review, Important 3).
  async function safeHead(chainId: number = DEFAULT_CHAIN_ID): Promise<bigint | null> {
    return readSafeHead(pool, chainId);
  }
  async function coverage(chainId: number = DEFAULT_CHAIN_ID) {
    const chainBaseSources = getBaseSourceIds(chainId);
    const [sourceResult, head, gapResult, poolResult, phaseResult] = await Promise.all([
      pool.query('SELECT id, status, confirmed_to_block, start_block FROM sources WHERE chain_id = $1', [chainId]),
      safeHead(chainId),
      pool.query('SELECT source_id, from_block, to_block, reason FROM source_gaps ORDER BY source_id, from_block'),
      pool.query(`SELECT DISTINCT CASE WHEN l.platform = 'pons' AND l.protocol_version = 'v2' THEN 'pons-v2-v4:' || lower(v.ref) ELSE v.source_id END AS id
        FROM venues v JOIN launches l ON l.chain_id = v.chain_id AND l.token_address = v.token_address
        WHERE v.chain_id = $1 AND v.kind = 'v4_pool' AND v.official = true`, [chainId]),
      pool.query(`SELECT count(*)::int AS count FROM launches l LEFT JOIN phase_observations p
        ON p.chain_id = l.chain_id AND p.token_address = l.token_address
        WHERE l.chain_id = $1 AND l.platform = 'pons' AND l.protocol_version = 'v2' AND p.status IS DISTINCT FROM 'verified'`, [chainId]),
    ]);
    const requiredSourceIds = [...chainBaseSources, ...poolResult.rows.map((row: Row) => string(row.id))];
    const byId = new Map(sourceResult.rows.map((row: Row) => [string(row.id), row]));
    const pendingSourceIds = requiredSourceIds.filter((id) => {
      const row = byId.get(id);
      return !row || head === null || row.status !== 'caught_up'
        || (BigInt(string(row.start_block)) <= head && BigInt(string(row.confirmed_to_block)) < head);
    });
    const missingRanges = gapResult.rows.filter((row: Row) => requiredSourceIds.includes(string(row.source_id)))
      .map((row: Row) => ({ sourceId: string(row.source_id),
      fromBlock: string(row.from_block), toBlock: string(row.to_block), reason: string(row.reason) }));
    if (number(phaseResult.rows[0]?.count) > 0) pendingSourceIds.push('pons-v2-phase');
    const finalizedTarget = head === null || head < 500n ? null : head - 500n;
    const launchParity = await Promise.all(getAllFactorySources({ chainId, enabledOnly: true })
      .map((source) => readLaunchParityCoverage(pool, source, finalizedTarget)));
    for (const item of launchParity) {
      if (item.status !== 'complete' && !pendingSourceIds.includes(item.sourceId)) pendingSourceIds.push(item.sourceId);
    }
    const pendingRepairs = await pool.query("SELECT count(*)::int AS count FROM launch_parity_repairs WHERE status = 'pending'");
    const parityAlerts = { mismatchedSources: launchParity.filter((item) => item.status === 'mismatch').length,
      stalledSources: launchParity.filter((item) => item.envioWatermark !== null && finalizedTarget !== null
        && BigInt(item.envioWatermark) < finalizedTarget).length,
      pendingRepairs: number(pendingRepairs.rows[0]?.count) };
    return { complete: pendingSourceIds.length === 0 && missingRanges.length === 0, pendingSourceIds, missingRanges,
      latestFinalizedFence: finalizedTarget?.toString() ?? null, launchParity, parityAlerts,
      incrementalSync: await incrementalSyncCoverage(chainId) };
  }

  // Observability for the near-realtime incremental sync path — separate from the sources-table
  // coverage above, which only the old full-table sync (still available offline) ever writes.
  async function incrementalSyncCoverage(chainId: number = DEFAULT_CHAIN_ID): Promise<IncrementalSyncCoverage> {
    const [headResult, tailConfirmed, historyConfirmed, unresolvedResult, coreMetadataResult, repairState] = await Promise.all([
      pool.query('SELECT head_block FROM envio_chain_progress WHERE chain_id = $1', [chainId]),
      readConfirmedSourceBlock(pool, chainId, STREAM_ORDER, 'tail'),
      readConfirmedSourceBlock(pool, chainId, STREAM_ORDER, 'history'),
      pool.query('SELECT count(*)::int AS count FROM unresolved_events WHERE chain_id = $1', [chainId]),
      pool.query("SELECT count(*)::int AS count FROM launches WHERE chain_id = $1 AND core_metadata_read_state = 'pending'", [chainId]),
      readRepairState(pool, chainId),
    ]);
    const observedHead = headResult.rows[0]?.head_block === undefined || headResult.rows[0]?.head_block === null
      ? null : BigInt(string(headResult.rows[0].head_block));
    return {
      observedEnvioHead: observedHead?.toString() ?? null,
      tailConfirmedBlock: tailConfirmed?.toString() ?? null,
      historyConfirmedBlock: historyConfirmed?.toString() ?? null,
      tailLagBlocks: observedHead !== null && tailConfirmed !== null ? (observedHead - tailConfirmed).toString() : null,
      historyBacklogBlocks: observedHead !== null && historyConfirmed !== null ? (observedHead - historyConfirmed).toString() : null,
      unresolvedEventCount: number(unresolvedResult.rows[0]?.count),
      pendingCoreMetadataCount: number(coreMetadataResult.rows[0]?.count),
      repair: {
        lastRunAt: repairState.lastRunAt?.toISOString() ?? null, lastSuccessAt: repairState.lastSuccessAt?.toISOString() ?? null,
        lastFailureAt: repairState.lastFailureAt?.toISOString() ?? null, lastFailureReason: repairState.lastFailureReason,
        failureCount: repairState.failureCount,
      },
    };
  }

  async function listLaunchesByVolume(query: LaunchListQuery): Promise<Page<LaunchSummary>> {
    const secret = process.env.VOLUME_CURSOR_SECRET;
    if (!secret) throw new Error('VOLUME_CURSOR_SECRET is required to use sort=volume24hUsd');
    const now = new Date();
    const ranking = await assertVolumeRankingAvailable(pool, now);
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const cursorValue = query.cursor ? decodeVolumeCursor(query.cursor, secret, nowSeconds) : null;
    const singleChain = singleChainFilter(query.chainId);
    const page = await readVolumeRankingPage(pool, {
      chainId: query.chainId, platform: query.platform, status: query.status, search: query.search,
      cursor: cursorValue && {
        rankOrder: cursorValue.rankOrder, volumeUsd: cursorValue.volumeUsd, launchBlock: cursorValue.launchBlock,
        launchTxHash: cursorValue.launchTxHash, launchLogIndex: cursorValue.launchLogIndex,
      },
      limit: query.limit,
      headBlock: singleChain !== null ? await safeHead(singleChain) : null,
      perChainHead: singleChain === null,
    });
    const nextCursor = page.nextCursor
      ? encodeVolumeCursor({ version: 2, sort: 'volume24hUsd', issuedAt: nowSeconds, ...page.nextCursor }, secret)
      : null;
    const statsByToken = await readLaunchStatsSnapshots(pool, page.rows.map((item) => ({ chainId: number(item.raw.chain_id), tokenAddress: string(item.raw.token_address) })));
    return {
      items: page.rows.map((item) => ({
        ...summary(item.raw, item.coverageComplete, statsForCoverage(statsByToken.get(`${number(item.raw.chain_id)}:${string(item.raw.token_address)}`)?.stats), statsByToken.get(`${number(item.raw.chain_id)}:${string(item.raw.token_address)}`)?.computedAt.toISOString() ?? null),
        officialVolume24hUsd: item.volumeUsd,
        officialVolume24hUsdApprox: item.rankCategory === 'positive',
        officialVolume24hUsdAsOf: item.rankCategory === 'null' ? null : new Date(item.windowEnd * 1000).toISOString(),
      })),
      nextCursor,
      ...(ranking.stale ? { rankingAgeSeconds: Math.floor(ranking.ageMs / 1000) } : {}),
    };
  }

  async function listLaunchesByMetric(query: LaunchListQuery): Promise<Page<LaunchSummary>> {
    const sort = query.sort ?? 'recent';
    const direction = query.direction ?? (sort === 'recent' ? 'asc' : 'desc');
    const ranking = sort === 'volume24hUsd' ? await assertVolumeRankingAvailable(pool, new Date()) : null;
    const singleChain = singleChainFilter(query.chainId);
    const result = await readMetricRankingPage(pool, {
      sort, direction, chainId: query.chainId, platform: query.platform, status: query.status, search: query.search,
      cursor: query.cursor, limit: query.limit,
      headBlock: singleChain !== null ? await safeHead(singleChain) : null,
      perChainHead: singleChain === null,
      since: Math.floor(Date.now() / 1000) - 86_400,
    });
    const statsByToken = await readLaunchStatsSnapshots(pool, result.rows.map((row) => ({ chainId: number(row.chain_id), tokenAddress: string(row.token_address) })));
    return {
      items: result.rows.map((row) => {
        const complete = Boolean(row.launch_coverage_complete);
        const snapshot = statsByToken.get(`${number(row.chain_id)}:${string(row.token_address)}`);
        const item = summary(row, complete, statsForCoverage(snapshot?.stats), snapshot?.computedAt.toISOString() ?? null);
        if (sort !== 'volume24hUsd') return item;
        const volume = row.rank_category === 'null' || row.volume_usd === null ? null : nullableString(row.volume_usd);
        return { ...item, officialVolume24hUsd: volume, officialVolume24hUsdApprox: row.rank_category === 'positive',
          officialVolume24hUsdAsOf: volume === null || row.window_end === null ? null : new Date(number(row.window_end) * 1000).toISOString() };
      }),
      nextCursor: result.nextCursor,
      ...(ranking?.stale ? { rankingAgeSeconds: Math.floor(ranking.ageMs / 1000) } : {}),
    };
  }

  // Volume and TVL history is cached for seconds to minutes. A launch whose figures or candles were just recomputed, or a pool holding
  // it that just had a swap, makes its cached answers stale: drop them so the refetch the announcement triggers reads the new buckets.
  // The bonding curve's depth is read from the chain too; a trade of the launch moves its reserves.
  events?.subscribe((event) => {
    if ((event.type === 'trade.created' || event.type === 'launch.changed') && event.tokenAddress) {
      curveDepthMemo.invalidate((key) => key === `${event.chainId}:${event.tokenAddress!.toLowerCase()}`, 0);
    }
  });
  events?.subscribe((event) => {
    const tokens = (event.type === 'launch.changed' || event.type === 'trade.created') && event.tokenAddress ? [event.tokenAddress]
      : event.type === 'pool.changed' ? event.poolTokens ?? [] : [];
    if (tokens.length === 0) return;
    const prefixes = tokens.map((token) => `${event.chainId}:${token.toLowerCase()}:`);
    launchHistoryMemo.invalidate((key) => prefixes.some((prefix) => key.startsWith(prefix)), 0);
    const byClient = tvlMemos.get(pool);
    if (byClient) {
      const chainClient = clientFor(event.chainId);
      const targets = chainClient ? [chainClient] : [...seenClients];
      for (const client of targets) {
        byClient.get(client)?.invalidate((key) => tokens.some((token) => key === `${event.chainId}:${token.toLowerCase()}`), 0);
      }
    }
  });
  const allBaseSourceIds = getBaseSourceIds();
  const v4SourcePrefixes = getV4SourceIdPrefixes();
  const store: ApiDeps['data'] = {
    async listSources() {
      const result = await pool.query('SELECT id, chain_id, version FROM sources ORDER BY id');
      return result.rows.filter((row: Row) => {
        const id = string(row.id);
        return allBaseSourceIds.includes(id) || v4SourcePrefixes.some((prefix) => id.startsWith(prefix));
      }).map((row: Row) => {
        const id = string(row.id);
        return { id, chainId: number(row.chain_id), platform: getLaunchpadSourcePlatform(id) ?? 'unknown', protocolVersion: string(row.version) };
      });
    },
    getCoverage: () => coverage(),
    async listLaunches(query: LaunchListQuery) {
      if (query.sort === 'volume24hUsd' && (query.direction === undefined || query.direction === 'desc')) return listLaunchesByVolume(query);
      if ((query.sort ?? 'recent') !== 'recent' || query.direction === 'desc') return listLaunchesByMetric(query);
      const singleChain = singleChainFilter(query.chainId);
      const head = singleChain !== null ? await safeHead(singleChain) : null;
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      const since = Math.floor(Date.now() / 1000) - 86_400;
      const params: unknown[] = [
        query.chainId === undefined ? null : [query.chainId].flat(),
        cursor?.blockNumber.toString() ?? null,
        cursor?.txHash ?? null,
        cursor?.logIndex ?? null,
        query.limit + 1,
        since,
        query.search ? escapeLike(query.search) : null,
        query.status ?? null,
        query.platform === undefined ? null : [query.platform].flat(),
        singleChain,
      ];
      const coverageExpr = singleChain !== null
        ? launchCoverageSql(params.push(head?.toString() ?? null))
        : launchCoverageSql('per_chain');
      const inWindowLaunchSql = process.env.API_ONLY_IN_WINDOW_ENTITIES === 'true'
        ? 'AND l.launch_block >= COALESCE((SELECT ecp.indexed_from_block FROM envio_chain_progress ecp WHERE ecp.chain_id = l.chain_id), 0)'
        : '';
      const result = await pool.query(`
        SELECT l.chain_id, l.token_address, l.name, l.symbol, l.platform, l.protocol_version, l.token_decimals,
          l.factory_address, l.quote_asset_address, l.quote_asset_symbol, l.quote_asset_decimals, l.lifecycle_status,
          l.v4_pool_fee, l.v4_tick_spacing, l.logo_uri, l.website_url, l.twitter_url, l.launch_timestamp,
          s.status AS source_status, l.launch_block AS block_number,
          l.launch_tx_hash AS tx_hash, l.launch_log_index AS log_index,
          (SELECT COALESCE(sum(t.quote_amount_raw), 0)::text FROM trades t
           WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address AND t.timestamp >= $6
             AND t.venue_id IN (SELECT v.id FROM venues v WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true)) AS official_volume_raw,
          vr.volume_usd::text AS launch_volume_usd, vr.rank_category AS launch_volume_rank_category,
          vr.window_end AS launch_volume_window_end,
          ${coverageExpr} AS launch_coverage_complete
        FROM (
          -- The page of launches comes first, straight from the (chain, block, tx, log) index, so the join with sources and the volume sum run for 51 rows
          -- only (joining first made the planner read and sort every launch).
          SELECT * FROM launches l
          WHERE ($1::integer[] IS NULL OR l.chain_id = ANY($1))
            -- With one chain the order of the (chain, block, tx, log) index is the page's order: an equality on the chain lets the planner walk it
            -- backwards and stop after the page (an = ANY(array) hid that and it read and sorted every launch).
            AND ($10::integer IS NULL OR l.chain_id = $10)
            ${inWindowLaunchSql}
            AND ($2::bigint IS NULL OR (l.launch_block, l.launch_tx_hash, l.launch_log_index) < ($2::bigint, $3::text, $4::integer))
            AND ($7::text IS NULL OR l.name ILIKE '%' || $7 || '%' ESCAPE '\\' OR l.symbol ILIKE '%' || $7 || '%' ESCAPE '\\')
            AND l.name IS NOT NULL AND l.symbol IS NOT NULL
            AND ($8::text IS NULL OR l.lifecycle_status = $8)
            AND ($9::text[] IS NULL OR l.platform = ANY($9))
          ORDER BY l.launch_block DESC, l.launch_tx_hash DESC, l.launch_log_index DESC LIMIT $5) l
        JOIN sources s ON s.id = l.source_id
        LEFT JOIN launch_volume24h_usd vr ON vr.chain_id = l.chain_id AND vr.token_address = l.token_address
        ORDER BY l.launch_block DESC, l.launch_tx_hash DESC, l.launch_log_index DESC`,
      params);
      const rows = result.rows as Row[];
      const statsByToken = await readLaunchStatsSnapshots(pool, rows.slice(0, query.limit).map((row) => ({ chainId: number(row.chain_id), tokenAddress: string(row.token_address) })));
      return page(rows, query.limit, (row) => {
        const snapshot = statsByToken.get(`${number(row.chain_id)}:${string(row.token_address)}`);
        const item = summary(row, Boolean(row.launch_coverage_complete), statsForCoverage(snapshot?.stats), snapshot?.computedAt.toISOString() ?? null);
        const volume = row.launch_volume_rank_category === 'null' || row.launch_volume_usd === null
          ? null : decimalString(row.launch_volume_usd);
        return { ...item, officialVolume24hUsd: volume,
          officialVolume24hUsdApprox: row.launch_volume_rank_category === 'positive',
          officialVolume24hUsdAsOf: volume === null || row.launch_volume_window_end === null
            ? null : new Date(number(row.launch_volume_window_end) * 1000).toISOString() };
      });
    },
    async getLaunch(chainId: number, tokenAddress: string): Promise<LaunchDetail | null> {
      const head = await safeHead(chainId);
      const since = Math.floor(Date.now() / 1000) - 86_400;
      const result = await pool.query(`SELECT l.*, s.status AS source_status,
        (SELECT COALESCE(sum(t.quote_amount_raw), 0)::text FROM trades t
         WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address AND t.timestamp >= $3
           AND t.venue_id IN (SELECT v.id FROM venues v WHERE v.chain_id = l.chain_id AND v.token_address = l.token_address AND v.official = true)) AS official_volume_raw,
        ${launchCoverageSql(4)} AS launch_coverage_complete
        FROM launches l JOIN sources s ON s.id = l.source_id
        WHERE l.chain_id = $1 AND l.token_address = $2 LIMIT 1`,
      [chainId, tokenAddress.toLowerCase(), since, head?.toString() ?? null]);
      const row = result.rows[0] as Row | undefined;
      if (!row) return null;
      const complete = Boolean(row.launch_coverage_complete);
      const tokenLower = tokenAddress.toLowerCase();
      const [quotePriceUsd, venueRows, lastPrice, snapshots, volumeResult] = await Promise.all([
        readQuotePriceUsd(pool, clientFor(chainId), chainId, string(row.quote_asset_address)),
        pool.query(`SELECT id, kind, ref, effective_from_block, effective_to_block FROM venues
          WHERE chain_id = $1 AND token_address = $2 AND official = true ORDER BY effective_from_block`, [chainId, tokenLower]),
        pool.query(`SELECT t.price_numerator_raw, t.price_denominator_raw, v.kind AS venue_kind FROM trades t
          JOIN venues v ON v.id = t.venue_id WHERE t.chain_id = $1 AND t.token_address = $2
          AND v.official = true AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL
          AND t.price_denominator_raw::numeric > 0
          ORDER BY t.block_number DESC, t.log_index DESC LIMIT 1`, [chainId, tokenLower]),
        readLaunchStatsSnapshots(pool, [{ chainId, tokenAddress: tokenLower }]),
        pool.query(`SELECT volume_usd::text AS volume_usd, rank_category, window_end FROM launch_volume24h_usd
          WHERE chain_id = $1 AND token_address = $2`, [chainId, tokenLower]),
      ]);
      const priced = lastPrice.rows[0] as Row | undefined;
      const snapshot = snapshots.get(`${chainId}:${tokenLower}`);
      const stats = statsForCoverage(snapshot?.stats);
      const volumeRow = volumeResult.rows[0] as Row | undefined;
      const volumeKnown = volumeRow !== undefined && volumeRow.rank_category !== 'null' && volumeRow.volume_usd !== null;
      // Derive live USD price directly from the latest verified trade spot price and current quote USD price
      // so the headline price never lags behind the live chart or renders "—" while waiting for launch_stats.
      const livePriceUsd = complete && priced && quotePriceUsd !== null
        ? multiplyRationalByUsd(parseRawBigInt(priced.price_numerator_raw), parseRawBigInt(priced.price_denominator_raw), Number(quotePriceUsd))
        : null;
      const resolvedStats = livePriceUsd !== null
        ? {
          ...stats,
          priceUsd: livePriceUsd,
          fdvUsd: rescaleLiveUsdMetric(stats.fdvUsd, stats.priceUsd, livePriceUsd),
          marketCapUsd: rescaleLiveUsdMetric(stats.marketCapUsd, stats.priceUsd, livePriceUsd),
        }
        : stats;
      return { ...summary(row, complete, resolvedStats, snapshot?.computedAt.toISOString() ?? null),
        officialVolume24hUsd: volumeKnown ? nullableString(volumeRow.volume_usd) : null,
        officialVolume24hUsdApprox: volumeRow?.rank_category === 'positive',
        officialVolume24hUsdAsOf: volumeKnown ? new Date(number(volumeRow.window_end) * 1000).toISOString() : null,
        description: row.description === null || row.description === undefined ? null : string(row.description),
        officialVenues: venueRows.rows.map((venue: Row) => ({
        id: string(venue.id), kind: string(venue.kind), ref: string(venue.ref),
        effectiveFromBlock: string(venue.effective_from_block),
        effectiveToBlock: venue.effective_to_block === null ? null : string(venue.effective_to_block),
      })), priceQuote: complete && priced
        ? formatPriceRational(parseRawBigInt(priced.price_numerator_raw), parseRawBigInt(priced.price_denominator_raw), 18) : null,
      quotePriceUsd,
      priceStale: row.protocol_version === 'v2' && row.lifecycle_status !== 'trading'
        && (row.lifecycle_status !== 'graduated' || priced?.venue_kind !== 'v4_pool') };
    },
    async listTrades(chainId: number, tokenAddress: string, query: ListQuery): Promise<Page<TradeResponse>> {
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      const result = await pool.query(`SELECT t.*, l.token_decimals, l.quote_asset_decimals, l.quote_asset_address AS launch_quote_asset_address
        FROM trades t JOIN venues v ON v.id = t.venue_id
        JOIN launches l ON l.chain_id = t.chain_id AND l.token_address = t.token_address
        WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true
          AND ($7::text IS NULL OR v.kind = $7)
          AND ($3::bigint IS NULL OR (t.block_number, t.tx_hash, t.log_index) < ($3::bigint, $4::text, $5::integer))
        ORDER BY t.block_number DESC, t.tx_hash DESC, t.log_index DESC LIMIT $6`,
      [chainId, tokenAddress.toLowerCase(), cursor?.blockNumber.toString() ?? null, cursor?.txHash ?? null,
        cursor?.logIndex ?? null, query.limit + 1, query.venue ?? null]);
      const rows = result.rows as Row[];
      const visible = rows.slice(0, query.limit);
      const quoteAssetAddress = visible[0] ? string(visible[0].launch_quote_asset_address) : null;
      const feed = quoteAssetAddress ? await resolveVerifiedFeed(pool, chainId, quoteAssetAddress) : null;
      const preloaded = quoteAssetAddress ? new Map([[`${chainId}:${quoteAssetAddress.toLowerCase()}`, feed]]) : undefined;
      const valuations = await valueTradesUsdBatch(pool, visible.map((row) => ({
        chainId, quoteAssetAddress: string(row.launch_quote_asset_address),
        trade: {
          timestamp: number(row.timestamp), quoteAmountRaw: BigInt(string(row.quote_amount_raw)),
          quoteAssetDecimals: nullableNumber(row.quote_asset_decimals), blockNumber: BigInt(string(row.block_number)), logIndex: number(row.log_index),
        },
      })), preloaded);
      if (feed && isAggregatorBackfillableFeed(feed)) {
        const pendingTimestamps = valuations
          .map((valuation, i) => (valuation.status === 'pending' ? number(visible[i]!.timestamp) : null))
          .filter((t): t is number => t !== null);
        if (pendingTimestamps.length > 0) {
          const nowSeconds = Math.floor(Date.now() / 1000);
          const rangeStart = Math.min(...pendingTimestamps) - 3600;
          const rangeEnd = Math.max(rangeStart, Math.min(nowSeconds, Math.max(...pendingTimestamps) + 3600));
          await enqueueRoundBackfillJob(pool, chainId, feed.feedAddress, rangeStart, rangeEnd).catch(() => {});
        }
      }
      return page(rows, query.limit, (row, i) => ({
        venueId: string(row.venue_id), blockNumber: string(row.block_number), txHash: string(row.tx_hash),
        logIndex: number(row.log_index), timestamp: number(row.timestamp), side: string(row.side),
        activityKind: string(row.activity_kind),
        tokenAmount: row.token_decimals === null ? null : formatUnits(BigInt(string(row.token_amount_raw)), number(row.token_decimals)),
        quoteAmount: row.quote_asset_decimals === null ? null : formatUnits(BigInt(string(row.quote_amount_raw)), number(row.quote_asset_decimals)),
        priceQuote: (() => {
          if (row.price_numerator_raw === null || row.price_denominator_raw === null) return null;
          const num = parseRawBigInt(row.price_numerator_raw);
          const den = parseRawBigInt(row.price_denominator_raw);
          return num >= 0n && den > 0n ? formatPriceRational(num, den, 18) : null;
        })(),
        traderAddress: string(row.trader_address),
        usdValue: valuations[i]!.status === 'priced' ? (valuations[i] as { status: 'priced'; usdValue: string }).usdValue : null,
        usdValueApprox: valuations[i]!.status === 'priced',
        usdValueStatus: valuations[i]!.status,
      })) as Page<TradeResponse>;
    },
    async listTransactions(chainId: number, tokenAddress: string, query: ListQuery): Promise<Page<TransactionResponse>> {
      const token = tokenAddress.toLowerCase();
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      // Fetched once regardless of branch — official rows already had this via their l.* join,
      // but pool rows never did (a pool_catalog row carries no decimals at all). One lookup for
      // the launch's own token decimals is cheap and avoids an RPC round trip per distinct pool
      // (final-review Important 3: the previous version called assetDecimals for the launch token
      // itself, redundant with this already-known, already-indexed value).
      const launchRow = (await pool.query('SELECT token_decimals FROM launches WHERE chain_id = $1 AND token_address = $2',
        [chainId, token])).rows[0] as Row | undefined;
      const tokenDecimals = launchRow ? nullableNumber(launchRow.token_decimals) : null;
      // Each branch applies the cursor and its own ORDER BY ... LIMIT before the UNION, so a branch
      // only ever produces one page's worth of rows. Sorting the whole union first made the heaviest
      // token (~129k trades) take 0.5-4.4s per page; measured with this shape it takes ~10ms.
      const result = await pool.query(`
        WITH official_page AS (
          SELECT 'official' AS source, t.venue_id, NULL::text AS protocol, NULL::text AS pool_id,
            NULL::text AS currency0, NULL::text AS currency1,
            t.tx_hash, t.log_index, t.block_number, t.timestamp, t.side, t.activity_kind,
            t.token_amount_raw AS amount_a_raw, t.quote_amount_raw AS amount_b_raw, t.trader_address,
            l.quote_asset_address, l.quote_asset_decimals
          FROM trades t
          JOIN venues v ON v.id = t.venue_id
          JOIN launches l ON l.chain_id = t.chain_id AND l.token_address = t.token_address
          WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true
            AND ($7::text IS NULL OR v.kind = $7)
            AND ($3::bigint IS NULL OR (t.block_number, t.tx_hash, t.log_index) < ($3::bigint, $4::text, $5::integer))
          ORDER BY t.block_number DESC, t.tx_hash DESC, t.log_index DESC
          LIMIT $6
        ),
        -- pt.chain_id = $1 is required (not implied by the pool_catalog join alone): without it,
        -- a token at the same address on another chain could pull that chain's pool swaps into
        -- this launch's feed (final-review Important 1).
        pool_page AS (
          -- Per pool, only its newest $6 swaps are read (an index walk from its latest block), then the pools are merged: a token held by 167 pools used to
          -- read and sort every swap of all of them (25,000 rows) to return one page.
          SELECT 'pool' AS source, NULL::text AS venue_id, pt.protocol, pt.pool_id,
            pc.currency0, pc.currency1,
            pt.tx_hash, pt.log_index, pt.block_number, pt.timestamp, NULL::text AS side, NULL::text AS activity_kind,
            pt.amount0_raw AS amount_a_raw, pt.amount1_raw AS amount_b_raw, pt.trader_address,
            NULL::text AS quote_asset_address, NULL::integer AS quote_asset_decimals
          FROM pool_catalog pc
          CROSS JOIN LATERAL (
            SELECT p.* FROM pool_trades p
            WHERE p.chain_id = pc.chain_id AND p.protocol = pc.protocol AND p.pool_id = pc.pool_id
              AND ($3::bigint IS NULL OR (p.block_number, p.tx_hash, p.log_index) < ($3::bigint, $4::text, $5::integer))
            ORDER BY p.block_number DESC, p.tx_hash DESC, p.log_index DESC
            LIMIT $6
          ) pt
          -- pc.chain_id = $1 is required (a token at the same address on another chain must not pull that chain's pool swaps into this feed).
          WHERE pc.chain_id = $1 AND pc.verified = true
            AND $7::text IS NULL
            AND EXISTS (SELECT 1 FROM pool_members m WHERE m.chain_id = pc.chain_id AND m.protocol = pc.protocol
              AND m.pool_id = pc.pool_id AND m.token_address = $2)
            AND NOT EXISTS (SELECT 1 FROM venues ov WHERE ov.chain_id = pc.chain_id
              AND ov.kind IN ('v4_pool','v3_pool') AND ov.ref = pc.pool_id AND ov.official = true)
          ORDER BY pt.block_number DESC, pt.tx_hash DESC, pt.log_index DESC
          LIMIT $6
        )
        SELECT * FROM (SELECT * FROM official_page UNION ALL SELECT * FROM pool_page) merged
        ORDER BY block_number DESC, tx_hash DESC, log_index DESC
        LIMIT $6`,
      [chainId, token, cursor?.blockNumber.toString() ?? null, cursor?.txHash ?? null,
        cursor?.logIndex ?? null, query.limit + 1, query.venue ?? null]);
      const rows = result.rows as Row[];
      const visible = rows.slice(0, query.limit);

      // Pool rows only carry raw amount0/amount1 — resolve the pool's counter (quote) asset's
      // decimals once per distinct address on this page, not once per row. The launch token's own
      // decimals (tokenDecimals, above) never needs this: only the OTHER side of a pool swap is an
      // arbitrary ERC20 with no already-known decimals.
      const distinctQuoteAddresses = [...new Set(visible
        .filter((row) => row.source === 'pool' && row.currency0 !== null)
        .map((row) => (string(row.currency0) === token ? string(row.currency1) : string(row.currency0))))];
      const txChainClient = clientFor(chainId);
      const decimalsByAddress = new Map<string, number | null>(
        await Promise.all(distinctQuoteAddresses.map(async (address) => [address, await assetDecimals(txChainClient, address)] as const)),
      );

      interface Interpreted { side: 'buy' | 'sell'; tokenAmountRaw: bigint; quoteAmountRaw: bigint;
        quoteAssetAddress: string | null; quoteAssetDecimals: number | null }
      function interpret(row: Row): Interpreted {
        if (row.source === 'official') {
          return { side: string(row.side) as 'buy' | 'sell', tokenAmountRaw: BigInt(string(row.amount_a_raw)),
            quoteAmountRaw: BigInt(string(row.amount_b_raw)), quoteAssetAddress: nullableString(row.quote_asset_address),
            quoteAssetDecimals: nullableNumber(row.quote_asset_decimals) };
        }
        const currency0 = nullableString(row.currency0);
        const currency1 = nullableString(row.currency1);
        const displayedIsCurrency0 = currency0 === token;
        const signed = BigInt(string(displayedIsCurrency0 ? row.amount_a_raw : row.amount_b_raw));
        const quoteSigned = BigInt(string(displayedIsCurrency0 ? row.amount_b_raw : row.amount_a_raw));
        const quoteAssetAddress = currency0 && currency1 ? (displayedIsCurrency0 ? currency1 : currency0) : null;
        return { side: poolTradeSide(string(row.protocol), signed), tokenAmountRaw: signed < 0n ? -signed : signed,
          quoteAmountRaw: quoteSigned < 0n ? -quoteSigned : quoteSigned, quoteAssetAddress,
          quoteAssetDecimals: quoteAssetAddress ? decimalsByAddress.get(quoteAssetAddress) ?? null : null };
      }
      const interpreted = visible.map(interpret);

      // Resolve one verified feed per DISTINCT quote asset on this page (not per row), then batch-value
      // all rows in 1 SQL query per feed and coalesce pending-backfill ranges per feed.
      const distinctQuoteAssets = [...new Set(interpreted.map((i) => i.quoteAssetAddress).filter((a): a is string => a !== null))];
      const feedByQuoteAsset = new Map(await Promise.all(distinctQuoteAssets.map(async (address) =>
        [address.toLowerCase(), await resolveVerifiedFeed(pool, chainId, address)] as const)));
      const valuations = await valueTradesUsdBatch(pool, visible.map((row, i) => {
        const info = interpreted[i]!;
        return {
          chainId, quoteAssetAddress: info.quoteAssetAddress,
          trade: {
            timestamp: number(row.timestamp), quoteAmountRaw: info.quoteAmountRaw,
            quoteAssetDecimals: info.quoteAssetDecimals,
            blockNumber: BigInt(string(row.block_number)), logIndex: number(row.log_index),
          },
        };
      }), feedByQuoteAsset);
      const pendingByFeed = new Map<string, number[]>();
      valuations.forEach((valuation, i) => {
        if (valuation.status !== 'pending') return;
        const feed = feedByQuoteAsset.get((interpreted[i]!.quoteAssetAddress ?? '').toLowerCase());
        if (!feed || !isAggregatorBackfillableFeed(feed)) return;
        const list = pendingByFeed.get(feed.feedAddress) ?? [];
        list.push(number(visible[i]!.timestamp));
        pendingByFeed.set(feed.feedAddress, list);
      });
      const nowSecTx = Math.floor(Date.now() / 1000);
      await Promise.all([...pendingByFeed.entries()].map(([feedAddress, timestamps]) => {
        const rangeStart = Math.min(...timestamps) - 3600;
        const rangeEnd = Math.max(rangeStart, Math.min(nowSecTx, Math.max(...timestamps) + 3600));
        return enqueueRoundBackfillJob(pool, chainId, feedAddress, rangeStart, rangeEnd).catch(() => {});
      }));

      return page(rows, query.limit, (row, i) => {
        const info = interpreted[i]!;
        return {
          source: row.source as 'official' | 'pool',
          venueId: nullableString(row.venue_id),
          pool: row.protocol ? { protocol: string(row.protocol) as 'uniswap_v4' | 'uniswap_v3' | 'uniswap_v2', poolId: string(row.pool_id) } : null,
          blockNumber: string(row.block_number), txHash: string(row.tx_hash), logIndex: number(row.log_index),
          timestamp: number(row.timestamp), side: info.side, activityKind: nullableString(row.activity_kind),
          tokenAmount: tokenDecimals === null ? null : formatUnits(info.tokenAmountRaw, tokenDecimals),
          quoteAmount: info.quoteAssetDecimals === null ? null : formatUnits(info.quoteAmountRaw, info.quoteAssetDecimals),
          quoteAssetAddress: info.quoteAssetAddress,
          traderAddress: string(row.trader_address),
          usdValue: valuations[i]!.status === 'priced' ? (valuations[i] as { status: 'priced'; usdValue: string }).usdValue : null,
          usdValueApprox: valuations[i]!.status === 'priced',
          usdValueStatus: valuations[i]!.status,
        };
      }) as Page<TransactionResponse>;
    },
    async listAllTransactions(query: GlobalTransactionQuery): Promise<Page<GlobalTransactionResponse>> {
      const cursor = query.cursor ? decodeCursor(query.cursor) : null;
      // Each branch applies the cursor and its own ORDER BY ... LIMIT before the UNION, so a branch only
      // produces one page of rows. NULLS LAST is not cosmetic: trades_global_order_idx and
      // pool_trades_global_order_idx are declared DESC NULLS LAST, and Postgres only walks an index for an
      // ORDER BY whose null ordering matches it (measured on trades: 39s without, 0.3s with).
      const inWindowOnly = process.env.API_ONLY_IN_WINDOW_ENTITIES === 'true';
      const inWindowOfficialSql = inWindowOnly
        ? 'AND l.launch_block >= COALESCE((SELECT ecp.indexed_from_block FROM envio_chain_progress ecp WHERE ecp.chain_id = l.chain_id), 0)'
        : '';
      const result = await pool.query(`
        WITH official_page AS (
          SELECT 'official' AS source, t.chain_id, t.token_address, t.venue_id, NULL::text AS protocol, NULL::text AS pool_id,
            NULL::text AS currency0, NULL::text AS currency1, t.tx_hash, t.log_index, t.block_number, t.timestamp,
            t.side, t.activity_kind, t.token_amount_raw AS amount_a_raw, t.quote_amount_raw AS amount_b_raw, t.trader_address,
            l.name, l.symbol, l.logo_uri, l.token_decimals,
            l.quote_asset_address, l.quote_asset_decimals, l.quote_asset_symbol
          FROM trades t
          JOIN venues v ON v.id = t.venue_id
          JOIN launches l ON l.chain_id = t.chain_id AND l.token_address = t.token_address
          WHERE v.official = true AND ($1::integer[] IS NULL OR t.chain_id = ANY($1))
            ${inWindowOfficialSql}
            AND ($2::bigint IS NULL OR (t.block_number, t.tx_hash, t.log_index) < ($2::bigint, $3::text, $4::integer))
          ORDER BY t.block_number DESC NULLS LAST, t.tx_hash DESC NULLS LAST, t.log_index DESC NULLS LAST
          LIMIT $5
        ),
        -- Swaps of any verified pool that holds a launched token, except a pool that is itself an official
        -- venue (those swaps are already official trades — never counted twice). A pool whose two sides are both
        -- launches is attributed to the lexicographically first one so each swap appears once.
        pool_page AS (
          SELECT 'pool' AS source, pt.chain_id, lt.token_address, NULL::text AS venue_id, pt.protocol, pt.pool_id,
            pc.currency0, pc.currency1, pt.tx_hash, pt.log_index, pt.block_number, pt.timestamp,
            NULL::text AS side, NULL::text AS activity_kind, pt.amount0_raw AS amount_a_raw, pt.amount1_raw AS amount_b_raw, pt.trader_address,
            l.name, l.symbol, l.logo_uri, l.token_decimals,
            NULL::text AS quote_asset_address, NULL::integer AS quote_asset_decimals, NULL::text AS quote_asset_symbol
          FROM pool_trades pt
          JOIN pool_catalog pc ON pc.chain_id = pt.chain_id AND pc.protocol = pt.protocol AND pc.pool_id = pt.pool_id AND pc.verified = true
          CROSS JOIN LATERAL (
            SELECT m.token_address FROM pool_members m
            JOIN launches ml ON ml.chain_id = m.chain_id AND ml.token_address = m.token_address
            WHERE m.chain_id = pc.chain_id AND m.protocol = pc.protocol AND m.pool_id = pc.pool_id
              ${inWindowOnly ? 'AND ml.launch_block >= COALESCE((SELECT ecp.indexed_from_block FROM envio_chain_progress ecp WHERE ecp.chain_id = ml.chain_id), 0)' : ''}
            ORDER BY m.token_address LIMIT 1
          ) lt
          JOIN launches l ON l.chain_id = pt.chain_id AND l.token_address = lt.token_address
          WHERE ($1::integer[] IS NULL OR pt.chain_id = ANY($1))
            ${inWindowOnly ? 'AND pc.block_number >= COALESCE((SELECT ecp.indexed_from_block FROM envio_chain_progress ecp WHERE ecp.chain_id = pc.chain_id), 0)' : ''}
            AND NOT EXISTS (SELECT 1 FROM venues ov WHERE ov.chain_id = pc.chain_id
              AND ov.kind IN ('v4_pool','v3_pool') AND ov.ref = pc.pool_id AND ov.official = true)
            AND ($2::bigint IS NULL OR (pt.block_number, pt.tx_hash, pt.log_index) < ($2::bigint, $3::text, $4::integer))
          ORDER BY pt.block_number DESC NULLS LAST, pt.tx_hash DESC NULLS LAST, pt.log_index DESC NULLS LAST
          LIMIT $5
        )
        SELECT * FROM (SELECT * FROM official_page UNION ALL SELECT * FROM pool_page) merged
        ORDER BY block_number DESC NULLS LAST, tx_hash DESC NULLS LAST, log_index DESC NULLS LAST
        LIMIT $5`,
      [query.chainId === undefined ? null : [query.chainId].flat(), cursor?.blockNumber.toString() ?? null, cursor?.txHash ?? null, cursor?.logIndex ?? null, query.limit + 1]);
      const rows = result.rows as Row[];
      const visible = rows.slice(0, query.limit);

      // A pool swap carries only raw amount0/amount1: resolve the counter (quote) asset's decimals once per
      // distinct (chainId, address) on this page. The launch token's own decimals come from its launch row.
      const ZERO = '0x0000000000000000000000000000000000000000';
      const poolQuoteAddress = (row: Row): string => (string(row.currency0) === string(row.token_address) ? string(row.currency1) : string(row.currency0));
      const distinctDecimalsAddresses = [...new Map([
        ...visible.filter((row) => row.source === 'pool').map((row) => {
          const rowChainId = number(row.chain_id);
          const address = poolQuoteAddress(row);
          return [`${rowChainId}:${address}`, { chainId: rowChainId, address }] as const;
        }),
        ...visible.filter((row) => nullableNumber(row.token_decimals) === null).map((row) => {
          const rowChainId = number(row.chain_id);
          const address = string(row.token_address);
          return [`${rowChainId}:${address}`, { chainId: rowChainId, address }] as const;
        }),
      ]).values()];
      const decimalsByChainAddress = new Map<string, number | null>(
        await mapWithConcurrency(distinctDecimalsAddresses, 6, async ({ chainId: rowChainId, address }) =>
          [`${rowChainId}:${address}`, await assetDecimals(clientFor(rowChainId), address)] as const),
      );

      interface Interpreted { chainId: number; side: string; tokenAmountRaw: bigint; quoteAmountRaw: bigint; quoteAddress: string; quoteDecimals: number | null; quoteSymbol: string | null }
      const interpreted: Interpreted[] = visible.map((row) => {
        const rowChainId = number(row.chain_id);
        if (row.source === 'official') {
          return { chainId: rowChainId, side: string(row.side), tokenAmountRaw: BigInt(string(row.amount_a_raw)), quoteAmountRaw: BigInt(string(row.amount_b_raw)),
            quoteAddress: string(row.quote_asset_address), quoteDecimals: nullableNumber(row.quote_asset_decimals), quoteSymbol: nullableString(row.quote_asset_symbol) };
        }
        const launchIsCurrency0 = string(row.currency0) === string(row.token_address);
        const tokenSigned = BigInt(string(launchIsCurrency0 ? row.amount_a_raw : row.amount_b_raw));
        const quoteSigned = BigInt(string(launchIsCurrency0 ? row.amount_b_raw : row.amount_a_raw));
        const quoteAddress = poolQuoteAddress(row);
        const nativeSymbol = getChainConfig(rowChainId)?.nativeSymbol ?? 'ETH';
        return { chainId: rowChainId, side: poolTradeSide(string(row.protocol), tokenSigned), tokenAmountRaw: tokenSigned < 0n ? -tokenSigned : tokenSigned,
          quoteAmountRaw: quoteSigned < 0n ? -quoteSigned : quoteSigned, quoteAddress,
          quoteDecimals: decimalsByChainAddress.get(`${rowChainId}:${quoteAddress}`) ?? null, quoteSymbol: quoteAddress === ZERO ? nativeSymbol : null };
      });

      // Symbol and logo of each distinct (chainId, quote asset) — and any unenriched launch token on this
      // page — resolved from cache/RPC with bounded concurrency so recent pool swaps never flood RPC with 429s.
      const resolvedMeta = new Map<string, { name: string | null; symbol: string | null; logoUri: string | null }>();
      const distinctMetaKeys = [...new Map([
        ...interpreted.map((i) => [`${i.chainId}:${i.quoteAddress}`, { chainId: i.chainId, address: i.quoteAddress }] as const),
        ...visible.filter((row) => nullableString(row.symbol) === null || nullableString(row.name) === null).map((row) => {
          const rowChainId = number(row.chain_id);
          const address = string(row.token_address);
          return [`${rowChainId}:${address}`, { chainId: rowChainId, address }] as const;
        }),
      ]).values()];
      await mapWithConcurrency(distinctMetaKeys, 6, async ({ chainId: rowChainId, address }) => {
        const resolver = quoteMetadataResolverFor(rowChainId);
        if (!resolver) return;
        const meta = await resolver.resolve(address).catch(() => null);
        if (meta) resolvedMeta.set(`${rowChainId}:${address}`, { name: meta.name, symbol: meta.symbol, logoUri: meta.logoUri });
      });
      const valuations = await valueTradesUsdBatch(pool, visible.map((row, i) => {
        const info = interpreted[i]!;
        return {
          chainId: number(row.chain_id), quoteAssetAddress: info.quoteAddress,
          trade: {
            timestamp: number(row.timestamp), quoteAmountRaw: info.quoteAmountRaw,
            quoteAssetDecimals: info.quoteDecimals,
            blockNumber: BigInt(string(row.block_number)), logIndex: number(row.log_index),
          },
        };
      }));
      // Demand-driven backfill, coalesced to one job per (chain, quote asset) on this page.
      const pendingByQuote = new Map<string, { chainId: number; quoteAsset: string; timestamps: number[] }>();
      valuations.forEach((valuation, i) => {
        if (valuation.status !== 'pending') return;
        const row = visible[i]!;
        const quoteAsset = interpreted[i]!.quoteAddress;
        const key = `${number(row.chain_id)}:${quoteAsset}`;
        const entry = pendingByQuote.get(key) ?? { chainId: number(row.chain_id), quoteAsset, timestamps: [] };
        entry.timestamps.push(number(row.timestamp));
        pendingByQuote.set(key, entry);
      });
      const nowSecAll = Math.floor(Date.now() / 1000);
      await Promise.all([...pendingByQuote.values()].map(async ({ chainId, quoteAsset, timestamps }) => {
        const feed = await resolveVerifiedFeed(pool, chainId, quoteAsset);
        if (feed && isAggregatorBackfillableFeed(feed)) {
          const rangeStart = Math.min(...timestamps) - 3600;
          const rangeEnd = Math.max(rangeStart, Math.min(nowSecAll, Math.max(...timestamps) + 3600));
          await enqueueRoundBackfillJob(pool, chainId, feed.feedAddress, rangeStart, rangeEnd).catch(() => {});
        }
      }));

      return page(rows, query.limit, (row, i) => {
        const info = interpreted[i]!;
        const tokenAddress = string(row.token_address);
        const tokenKey = `${info.chainId}:${tokenAddress}`;
        const tokenMeta = resolvedMeta.get(tokenKey);
        const tokenDecimals = nullableNumber(row.token_decimals) ?? decimalsByChainAddress.get(tokenKey) ?? null;
        const quoteKey = `${info.chainId}:${info.quoteAddress}`;
        return {
          source: row.source as 'official' | 'pool',
          token: { chainId: number(row.chain_id), tokenAddress,
            name: nullableString(row.name) ?? tokenMeta?.name ?? null,
            symbol: nullableString(row.symbol) ?? tokenMeta?.symbol ?? null,
            logoUri: nullableString(row.logo_uri) ?? tokenMeta?.logoUri ?? null },
          venueId: nullableString(row.venue_id),
          pool: row.protocol ? { protocol: string(row.protocol) as 'uniswap_v4' | 'uniswap_v3' | 'uniswap_v2', poolId: string(row.pool_id) } : null,
          blockNumber: string(row.block_number), txHash: string(row.tx_hash),
          logIndex: number(row.log_index), timestamp: number(row.timestamp), side: info.side, activityKind: nullableString(row.activity_kind),
          tokenAmount: tokenDecimals === null ? null : formatUnits(info.tokenAmountRaw, tokenDecimals),
          quoteAmount: info.quoteDecimals === null ? null : formatUnits(info.quoteAmountRaw, info.quoteDecimals),
          quoteAsset: { address: info.quoteAddress, symbol: resolvedMeta.get(quoteKey)?.symbol ?? info.quoteSymbol,
            logoUri: resolvedMeta.get(quoteKey)?.logoUri ?? null },
          traderAddress: string(row.trader_address),
          usdValue: valuations[i]!.status === 'priced' ? (valuations[i] as { status: 'priced'; usdValue: string }).usdValue : null,
          usdValueApprox: valuations[i]!.status === 'priced',
          usdValueStatus: valuations[i]!.status,
        };
      }) as Page<GlobalTransactionResponse>;
    },
    async listUsdCandles(chainId: number, tokenAddress: string, intervalSeconds: number, before?: number): Promise<{ items: readonly UsdCandleResponse[]; complete: boolean }> {
      const head = await safeHead(chainId);
      const launch = (await pool.query(`SELECT ${launchCoverageSql(3)} AS launch_coverage_complete
        FROM launches l WHERE l.chain_id = $1 AND l.token_address = $2 LIMIT 1`,
      [chainId, tokenAddress.toLowerCase(), head?.toString() ?? null])).rows[0] as Row | undefined;
      if (!launch) return { items: [], complete: false };
      const end = before ?? Math.floor(Date.now() / 1000) + 1;
      const start = Math.floor((end - 1) / intervalSeconds) * intervalSeconds - 499 * intervalSeconds;
      const dirtyEnd = (Math.floor((end - 1) / intervalSeconds) + 1) * intervalSeconds;
      // A bucket with any unpriced trade is not a candle (a gap, never an invented price).
      const rows = (await pool.query(`SELECT bucket_start, trim_scale(open)::text AS open, trim_scale(high)::text AS high,
          trim_scale(low)::text AS low, trim_scale(close)::text AS close, volume_usd, trade_count
        FROM launch_usd_candle_buckets WHERE chain_id = $1 AND token_address = $2 AND interval_seconds = $3
          AND bucket_start >= $4 AND bucket_start < $5 AND unpriced_count = 0
          AND NOT EXISTS (SELECT 1 FROM candle_dirty_buckets d WHERE d.chain_id = $1 AND d.token_address = $2
            AND d.bucket_start >= launch_usd_candle_buckets.bucket_start
            AND d.bucket_start < launch_usd_candle_buckets.bucket_start + $3)
        ORDER BY bucket_start DESC LIMIT 500`, [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, end])).rows as Row[];
      const dirtyStarts = (await pool.query(`SELECT bucket_start FROM (
        SELECT DISTINCT (bucket_start / $3::bigint) * $3::bigint AS bucket_start
        FROM candle_dirty_buckets WHERE chain_id = $1 AND token_address = $2 AND bucket_start >= $4 AND bucket_start < $5
      ) dirty WHERE bucket_start < $6 ORDER BY bucket_start DESC LIMIT 20`,
      [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, dirtyEnd, end])).rows.map((row: Row) => number(row.bucket_start));
      let hasUnpricedLive = false;
      if (dirtyStarts.length > 0) {
        const live = await pool.query(`WITH priced AS (
          SELECT d.bucket_start, t.block_number, t.log_index,
            ${USD_TRADE_VOLUME_SQL} AS usd,
            ${USD_TRADE_SPOT_PRICE_SQL} AS price
          FROM unnest($3::bigint[]) AS d(bucket_start)
          JOIN trades t ON t.chain_id = $1 AND t.token_address = $2
            AND t.timestamp >= d.bucket_start AND t.timestamp < d.bucket_start + $4
          JOIN venues v ON v.id = t.venue_id AND v.official = true
          JOIN launches l ON l.chain_id = t.chain_id AND l.token_address = t.token_address
          LEFT JOIN quote_usd_feeds f ON f.chain_id = l.chain_id AND f.quote_asset_address = l.quote_asset_address
            AND f.verification_status = 'verified'
          LEFT JOIN LATERAL (SELECT answer_raw, decimals, updated_at FROM quote_usd_price_rounds
            WHERE chain_id = f.chain_id AND feed_address = f.feed_address AND (block_number, log_index) <= (t.block_number, t.log_index)
            ORDER BY block_number DESC, log_index DESC LIMIT 1) r ON true
        )
        SELECT bucket_start, trim_scale((array_agg(price ORDER BY block_number, log_index) FILTER (WHERE price IS NOT NULL))[1])::text AS open,
          trim_scale(max(price))::text AS high, trim_scale(min(price))::text AS low,
          trim_scale((array_agg(price ORDER BY block_number DESC, log_index DESC) FILTER (WHERE price IS NOT NULL))[1])::text AS close,
          coalesce(sum(usd), 0)::numeric(40,6)::text AS volume_usd, count(*)::int AS trade_count,
          (count(*) FILTER (WHERE price IS NULL OR usd IS NULL))::int AS unpriced_count
        FROM priced GROUP BY bucket_start`, [chainId, tokenAddress.toLowerCase(), dirtyStarts, intervalSeconds]);
        for (const row of live.rows as Row[]) {
          if (number(row.unpriced_count) === 0) rows.push(row);
          else hasUnpricedLive = true;
        }
      }
      // Until the backfill has covered history and no buckets in the window have unpriced trades, report incomplete.
      const [backfilled, unpricedPersisted] = await Promise.all([
        isRollupBackfilled(pool, 'launch_usd_candles'),
        pool.query(`SELECT 1 FROM launch_usd_candle_buckets WHERE chain_id = $1 AND token_address = $2
          AND interval_seconds = $3 AND bucket_start >= $4 AND bucket_start < $5 AND unpriced_count > 0 LIMIT 1`,
        [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, end]),
      ]);
      return {
        complete: Boolean(launch.launch_coverage_complete) && backfilled && dirtyStarts.length === 0
          && !hasUnpricedLive && (unpricedPersisted.rowCount ?? 0) === 0,
        items: rows.sort((a, b) => number(b.bucket_start) - number(a.bucket_start)).slice(0, 500).map((row) => ({
          intervalSeconds, bucketStart: number(row.bucket_start), open: string(row.open), high: string(row.high),
          low: string(row.low), close: string(row.close), volumeUsd: string(row.volume_usd), tradeCount: number(row.trade_count),
        })),
      };
    },
    listLaunchHistory: (chainId, tokenAddress, window) => launchHistoryMemo(
      `${chainId}:${tokenAddress.toLowerCase()}:${window.intervalSeconds}:${window.buckets}:${window.venueKind ?? ''}`, { chainId, tokenAddress, window }),
    // Without an RPC client these are left out, so the routes answer 503 (unavailable) instead of a misleading 404.
    ...(hasLiveRpc(rpcClient) ? { getCurveDepth: (chainId: number, tokenAddress: string) => curveDepthMemo(`${chainId}:${tokenAddress.toLowerCase()}`, { chainId, tokenAddress }) } : {}),
    async getCurveSummary(chainId: number, tokenAddress: string): Promise<CurveSummary | null> {
      const token = tokenAddress.toLowerCase();
      const venue = (await pool.query(`SELECT v.id, v.ref, v.effective_to_block, l.quote_asset_decimals FROM venues v
        JOIN launches l ON l.chain_id = v.chain_id AND l.token_address = v.token_address
        WHERE v.chain_id = $1 AND v.token_address = $2 AND v.kind = 'curve' AND v.official = true LIMIT 1`, [chainId, token])).rows[0] as Row | undefined;
      if (!venue || venue.quote_asset_decimals === null) return null;
      const since = Math.floor(Date.now() / 1000) - 86_400;
      // The token's own indexes (chain, token, timestamp / block) narrow the scan; filtering by venue alone read millions of rows (7 s+ on a busy dev DB).
      const volume = (await pool.query(`SELECT COALESCE(sum(quote_amount_raw), 0)::text AS raw, count(*)::int AS trades FROM trades
        WHERE chain_id = $1 AND token_address = $2 AND venue_id = $3 AND timestamp >= $4`, [chainId, token, string(venue.id), since])).rows[0] as Row;
      const last = (await pool.query(`SELECT price_numerator_raw, price_denominator_raw FROM trades WHERE chain_id = $1 AND token_address = $2 AND venue_id = $3
        AND price_numerator_raw IS NOT NULL AND price_denominator_raw IS NOT NULL AND price_denominator_raw::numeric > 0
        ORDER BY block_number DESC, log_index DESC LIMIT 1`, [chainId, token, string(venue.id)])).rows[0] as Row | undefined;
      return {
        venueId: string(venue.id), curveAddress: string(venue.ref), active: venue.effective_to_block === null,
        volume24hQuote: formatUnits(BigInt(string(volume.raw)), number(venue.quote_asset_decimals)), tradeCount24h: number(volume.trades),
        lastPriceQuote: last ? formatPriceRational(parseRawBigInt(last.price_numerator_raw), parseRawBigInt(last.price_denominator_raw), 18) : null,
      };
    },
    async listCandles(chainId: number, tokenAddress: string, intervalSeconds: number, before?: number, venueKind?: string): Promise<{ items: readonly CandleResponse[]; complete: boolean }> {
      const head = await safeHead(chainId);
      const launchResult = await pool.query(`SELECT quote_asset_address, quote_asset_decimals,
        ${launchCoverageSql(3)} AS launch_coverage_complete
        FROM launches l WHERE l.chain_id = $1 AND l.token_address = $2 LIMIT 1`,
      [chainId, tokenAddress.toLowerCase(), head?.toString() ?? null]);
      const launch = launchResult.rows[0] as Row | undefined;
      if (!launch || launch.quote_asset_decimals === null) return { items: [], complete: false };
      const end = before ?? Math.floor(Date.now() / 1000) + 1;
      const start = Math.floor((end - 1) / intervalSeconds) * intervalSeconds - 499 * intervalSeconds;
      const cacheState = await pool.query('SELECT backfill_complete FROM candle_cache_state WHERE id = 1');
      // The whole window, aggregated by the database: one row per candle instead of every trade of the window (a token with 90,000 trades took 49 s to
      // load its 1D candles by reading each one into memory). Same rules as buildOfficialCandles: a bucket holding any unpriced trade is left out, open and
      // close are the first and last trade by (block, log), high and low the highest and lowest price (the earliest trade wins a tie; prices are ordered as
      // doubles, which halves the cost and cannot change a price shown to 18 decimals).
      const aggregatedCandles = async (): Promise<{ items: CandleResponse[]; allPriced: boolean }> => {
        const result = await pool.query(`SELECT (t.timestamp / $3::bigint) * $3::bigint AS bucket_start,
            bool_or(t.price_numerator_raw IS NULL OR t.price_denominator_raw IS NULL OR t.price_denominator_raw::numeric <= 0) AS any_unpriced,
            (array_agg(t.price_numerator_raw || '/' || t.price_denominator_raw ORDER BY t.block_number, t.log_index)
              FILTER (WHERE t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0))[1] AS open_price,
            (array_agg(t.price_numerator_raw || '/' || t.price_denominator_raw ORDER BY t.block_number DESC, t.log_index DESC)
              FILTER (WHERE t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0))[1] AS close_price,
            (array_agg(t.price_numerator_raw || '/' || t.price_denominator_raw
              ORDER BY t.price_numerator_raw::float8 / NULLIF(t.price_denominator_raw::float8, 0) DESC NULLS LAST, t.block_number, t.log_index)
              FILTER (WHERE t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0))[1] AS high_price,
            (array_agg(t.price_numerator_raw || '/' || t.price_denominator_raw
              ORDER BY t.price_numerator_raw::float8 / NULLIF(t.price_denominator_raw::float8, 0) ASC NULLS LAST, t.block_number, t.log_index)
              FILTER (WHERE t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL AND t.price_denominator_raw::numeric > 0))[1] AS low_price,
            sum(t.quote_amount_raw::numeric)::text AS quote_volume_raw
          FROM trades t JOIN venues v ON v.id = t.venue_id
          WHERE t.chain_id = $1 AND t.token_address = $2 AND v.official = true
            AND ($6::text IS NULL OR v.kind = $6)
            AND t.timestamp >= $4 AND t.timestamp < $5
          GROUP BY 1 ORDER BY 1`, [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, end, venueKind ?? null]);
        const rational = (value: string) => { const [numerator, denominator] = value.split('/'); return formatPriceRational(parseRawBigInt(numerator!), parseRawBigInt(denominator!), 18); };
        const rows = result.rows as Row[];
        const items = rows.filter((row) => !row.any_unpriced).map((row) => ({
          intervalSeconds, bucketStart: number(row.bucket_start),
          open: rational(string(row.open_price)), high: rational(string(row.high_price)), low: rational(string(row.low_price)), close: rational(string(row.close_price)),
          quoteVolume: formatUnits(BigInt(string(row.quote_volume_raw)), number(launch.quote_asset_decimals)),
        }));
        return { items, allPriced: !rows.some((row) => row.any_unpriced) };
      };
      const directCandles = async (bucketStarts: readonly number[]): Promise<{ items: CandleResponse[]; allPriced: boolean }> => {
        const result = await pool.query(`SELECT t.* FROM unnest($3::bigint[]) AS b(bucket_start)
            JOIN trades t ON t.chain_id = $1 AND t.token_address = $2
              AND t.timestamp >= b.bucket_start AND t.timestamp < b.bucket_start + $4
            JOIN venues v ON v.id = t.venue_id AND v.official = true
            ORDER BY t.block_number, t.log_index`, [chainId, tokenAddress.toLowerCase(), bucketStarts, intervalSeconds]);
        const rows = result.rows as Row[];
        const mapped: Trade[] = rows.map((row) => ({ chainId, tokenAddress: tokenAddress.toLowerCase() as Address,
          venueId: string(row.venue_id), blockNumber: BigInt(string(row.block_number)), blockHash: string(row.block_hash) as Hash,
          txHash: string(row.tx_hash) as Hash, logIndex: number(row.log_index), timestamp: number(row.timestamp),
          side: string(row.side) as Trade['side'], tokenAmountRaw: BigInt(string(row.token_amount_raw)),
          quoteAmountRaw: BigInt(string(row.quote_amount_raw)), quoteAssetAddress: string(row.quote_asset_address) as Address,
          sourceEvent: string(row.source_event), activityKind: string(row.activity_kind) as Trade['activityKind'],
          priceNumeratorRaw: row.price_numerator_raw === null ? null : parseRawBigInt(row.price_numerator_raw),
          priceDenominatorRaw: row.price_denominator_raw === null ? null : parseRawBigInt(row.price_denominator_raw),
          traderAddress: string(row.trader_address) as Address,
        }));
        const items = buildOfficialCandles(mapped, intervalSeconds, { chainId, tokenAddress: tokenAddress.toLowerCase() as Address,
          quoteAssetAddress: string(launch.quote_asset_address) as Address,
          venueIds: new Set(rows.map((row) => string(row.venue_id))), complete: true })
          .map((candle) => ({ intervalSeconds, bucketStart: candle.bucketStart,
            open: candle.open, high: candle.high, low: candle.low, close: candle.close,
            quoteVolume: formatUnits(candle.quoteVolumeRaw, number(launch.quote_asset_decimals)) }));
        return { items, allPriced: !rows.some((row) => row.price_numerator_raw === null || row.price_denominator_raw === null) };
      };
      // The pre-aggregated cache has no venue dimension, so a venue-scoped request always reads trades directly.
      if (venueKind === undefined && cacheState.rows[0]?.backfill_complete === true) {
        const [cached, pending] = await Promise.all([
          pool.query(`SELECT c.bucket_start, c.open, c.high, c.low, c.close, c.quote_volume_raw
            FROM candles c WHERE c.chain_id = $1 AND c.token_address = $2 AND c.interval_seconds = $3
              AND c.bucket_start >= $4 AND c.bucket_start < $5
              AND NOT EXISTS (SELECT 1 FROM candle_dirty_buckets d
                WHERE d.chain_id = c.chain_id AND d.token_address = c.token_address
                  AND d.bucket_start >= c.bucket_start AND d.bucket_start < c.bucket_start + $3)
            ORDER BY c.bucket_start DESC LIMIT 500`, [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, end]),
          pool.query(`SELECT
              EXISTS (SELECT 1 FROM candle_dirty_buckets d WHERE d.chain_id = $1 AND d.token_address = $2
                AND d.bucket_start >= $3 AND d.bucket_start < $4) AS dirty,
              EXISTS (SELECT 1 FROM candle_unpriced_buckets u
                WHERE u.chain_id = $1 AND u.token_address = $2
                  AND u.bucket_start >= $3 AND u.bucket_start < $4) AS unpriced`,
          [chainId, tokenAddress.toLowerCase(), start, end]),
        ]);
        const state = pending.rows[0] as Row;
        const dirtyStarts = state.dirty ? (await pool.query(`SELECT bucket_start FROM (
          SELECT DISTINCT (bucket_start / $3::bigint) * $3::bigint AS bucket_start
          FROM candle_dirty_buckets WHERE chain_id = $1 AND token_address = $2
            AND bucket_start >= $4 AND bucket_start < $5
        ) dirty ORDER BY bucket_start DESC LIMIT 20`,
        [chainId, tokenAddress.toLowerCase(), intervalSeconds, start, end])).rows.map((row: Row) => number(row.bucket_start)) : [];
        const live = dirtyStarts.length > 0 ? (await directCandles(dirtyStarts)).items : [];
        const byBucket = new Map<number, CandleResponse>();
        for (const row of cached.rows as Row[]) byBucket.set(number(row.bucket_start), { intervalSeconds, bucketStart: number(row.bucket_start),
          open: string(row.open), high: string(row.high), low: string(row.low), close: string(row.close),
          quoteVolume: formatUnits(BigInt(string(row.quote_volume_raw)), number(launch.quote_asset_decimals)) });
        for (const candle of live) byBucket.set(candle.bucketStart, candle);
        return { complete: Boolean(launch.launch_coverage_complete) && !state.dirty && !state.unpriced,
          items: [...byBucket.values()].sort((a, b) => b.bucketStart - a.bucketStart).slice(0, 500) };
      }
      const candles = await aggregatedCandles();
      return { complete: Boolean(launch.launch_coverage_complete) && candles.allPriced,
        items: candles.items.reverse() };
    },
  };
  return withLaunchListCache(store, events);
}
