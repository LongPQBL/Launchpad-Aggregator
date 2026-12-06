import type { Pool } from 'pg';
import { parseUnits } from 'viem';
import type { Address } from 'viem';
import { mapWithConcurrency } from '../../indexer/concurrency.js';
import { DERIVED_POOL_SOURCE } from './derivedReference.js';
import { upsertQuoteFeed } from './feedRegistry.js';
import { upsertPriceRounds, type PriceRound } from './priceRounds.js';
import { MAX_PRICE_AGE_SECONDS } from './constants.js';

// Tokenized stocks that have no on-chain oracle feed are priced from the stock itself (1 token = 1 share): the closing price of each
// finished bar of Robinhood's public historicals API is stored as an oracle round in the same table the on-chain feeds use, so trade
// valuation, volume rollups, candles and TVL read it unchanged. The "feed" of such an asset is the token's own address.
export const STOCK_REFERENCE_SOURCE = 'stock-reference';

const HISTORICALS_URL = 'https://api.robinhood.com/marketdata/historicals/';
const DECIMALS = 8;
const HISTORY_SECONDS = 365 * 86_400;
const HOURLY_HISTORY_SECONDS = 90 * 86_400;
// `logIndex` is a Postgres integer: the largest value places the round after every trade of the block it is located in.
const MAX_LOG_INDEX = 2_147_483_647;
// Synthetic carry-forward rounds occupy `[1e13, 2e13)`, disjoint from small Chainlink aggregator IDs,
// Unix-epoch Robinhood bar IDs (~1.8e9), and 64-bit phase-encoded Chainlink proxy IDs (>= 2^64).
const SYNTHETIC_CARRY_ROUND_ID_OFFSET = 10_000_000_000_000n;
const SYNTHETIC_CARRY_ROUND_ID_END = 20_000_000_000_000n;
const MAX_PRICE_USD = 1e12;
const SAFE_SYMBOL_PATTERN = /^[A-Z0-9.-]{1,16}$/;
// Tokenized equity feeds pause during US weekends & 3-day market holidays (up to ~80h from Fri close to Tue open).
// Bridge gaps in (18h, 96h] first with real Robinhood 24/7 historical bars and, for remaining closed-exchange
// intervals, carry forward the verified closing price every 12h. Gaps > 96h still fail closed.
const CLOSURE_GAP_MIN_SECONDS = 18 * 3600;
const CLOSURE_GAP_MAX_SECONDS = 96 * 3600;
const CLOSURE_STEP_SECONDS = 12 * 3600;
const DOWNSTREAM_MAX_PRICE_AGE_SECONDS = MAX_PRICE_AGE_SECONDS;

export interface StockBar { begins_at: string; close_price: string }
export type BlockLocate = (seconds: number) => Promise<{ block: bigint; timestamp: number } | null>;
// `lookbackSeconds` is how far back a window's bars are stored (the API may return more).
interface Window { interval: '5minute' | 'hour' | 'day'; span: 'day' | 'week' | '3month' | 'year'; barSeconds: number; lookbackSeconds: number }
const DAILY_YEAR: Window = { interval: 'day', span: 'year', barSeconds: 86_400, lookbackSeconds: HISTORY_SECONDS };
const HOURLY_HISTORY: Window = { interval: 'hour', span: '3month', barSeconds: 3600, lookbackSeconds: HOURLY_HISTORY_SECONDS };
const HOURLY_WEEK: Window = { interval: 'hour', span: 'week', barSeconds: 3600, lookbackSeconds: 7 * 86_400 };
const RECENT_WEEK: Window = { interval: '5minute', span: 'week', barSeconds: 300, lookbackSeconds: 7 * 86_400 };
const RECENT_DAY: Window = { interval: '5minute', span: 'day', barSeconds: 300, lookbackSeconds: 86_400 };

/** The usable bars of a historicals response: a parseable start time and a positive close. */
export function parseStockBars(response: unknown): StockBar[] {
  const results = (response as { results?: unknown } | null)?.results;
  const historicals = Array.isArray(results) ? (results[0] as { historicals?: unknown } | undefined)?.historicals : undefined;
  if (!Array.isArray(historicals)) return [];
  const bars: StockBar[] = [];
  for (const raw of historicals as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { begins_at?: unknown; close_price?: unknown };
    if (typeof item.begins_at !== 'string' || typeof item.close_price !== 'string' || Number.isNaN(Date.parse(item.begins_at))) continue;
    if (!/^\d+(\.\d+)?$/.test(item.close_price)) continue;
    const parsed = Number(item.close_price);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_PRICE_USD) continue;
    bars.push({ begins_at: item.begins_at, close_price: item.close_price });
  }
  return bars;
}

/**
 * One round per finished bar newer than `afterSeconds`: priced at the bar's close, dated at its end, located at the last block at or before that
 * moment. A bar that has not closed yet is left for a later pass (its close would still move), and one whose block cannot be found is skipped.
 */
const BAR_LOCATE_CONCURRENCY = 2;

export async function barsToRounds(bars: readonly StockBar[], barSeconds: number, nowSeconds: number, afterSeconds: number, locate: BlockLocate): Promise<PriceRound[]> {
  const eligible = bars
    .map((bar) => ({ bar, end: Math.floor(Date.parse(bar.begins_at) / 1000) + barSeconds }))
    .filter(({ end }) => end <= nowSeconds && end > afterSeconds);
  const locatedList = await mapWithConcurrency(eligible, BAR_LOCATE_CONCURRENCY, async ({ bar, end }) => {
    let answerRaw: bigint;
    try {
      answerRaw = parseUnits(bar.close_price, DECIMALS);
    } catch {
      return null;
    }
    if (answerRaw <= 0n) return null;
    const located = await locate(end);
    if (!located) return null;
    return {
      roundId: BigInt(end), answerRaw,
      decimals: DECIMALS, startedAt: end - barSeconds, updatedAt: end, blockNumber: located.block, logIndex: MAX_LOG_INDEX,
    } satisfies PriceRound;
  });
  return locatedList.filter((round): round is PriceRound => round !== null);
}

export interface StockReferenceDeps {
  fetchJson(url: string): Promise<unknown>;
  /** The stock symbol of a tokenized asset on this chain (Robinhood's asset directory), or null. */
  symbolOf(address: string): Promise<string | null>;
  locate: BlockLocate;
}
export interface StockReferenceReport { registered: number; feeds: number; inserted: number }

// Quote assets the chain's launches and pools use that no verified feed covers yet.
async function uncoveredQuoteAssets(pool: Pool, chainId: number): Promise<string[]> {
  const result = await pool.query(
    `SELECT address FROM (
       SELECT quote_asset_address AS address FROM launches WHERE chain_id = $1
       UNION SELECT currency0 FROM pool_catalog WHERE chain_id = $1
       UNION SELECT currency1 FROM pool_catalog WHERE chain_id = $1
     ) assets
     WHERE address <> '0x0000000000000000000000000000000000000000'
       AND NOT EXISTS (SELECT 1 FROM quote_usd_feeds f WHERE f.chain_id = $1 AND f.quote_asset_address = assets.address AND f.verification_status = 'verified')`,
    [chainId]);
  return (result.rows as { address: string }[]).map((row) => row.address.toLowerCase());
}

async function fetchBars(deps: StockReferenceDeps, symbol: string, window: Window): Promise<StockBar[]> {
  if (!SAFE_SYMBOL_PATTERN.test(symbol)) return [];
  const query = new URLSearchParams({ symbols: symbol, interval: window.interval, span: window.span, bounds: '24_7' });
  return parseStockBars(await deps.fetchJson(`${HISTORICALS_URL}?${query.toString()}`));
}

/** Excludes rounds whose located block already contains a canonical on-chain Chainlink round, preventing same-block MAX_LOG_INDEX shadowing. */
async function filterOutCanonicalBlocks(pool: Pool, chainId: number, feedAddress: string, rounds: readonly PriceRound[]): Promise<PriceRound[]> {
  if (rounds.length === 0) return [];
  const blocks = [...new Set(rounds.map((r) => r.blockNumber.toString()))];
  const existing = await pool.query<{ block_number: string }>(
    `SELECT DISTINCT block_number::text AS block_number
     FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2 AND log_index < $3 AND block_number = ANY($4::bigint[])`,
    [chainId, feedAddress.toLowerCase(), MAX_LOG_INDEX, blocks],
  );
  if (existing.rows.length === 0) return [...rounds];
  const occupied = new Set(existing.rows.map((r) => r.block_number));
  return rounds.filter((r) => !occupied.has(r.blockNumber.toString()));
}

/**
 * Bridges weekend / US holiday market-closure gaps `(18h, 96h]` for a tokenized-equity feed:
 * first populates any real Robinhood 24/7 hourly bars inside the gap, then carries forward the
 * verified closing price every 12h during genuine closed-exchange intervals so `MAX_PRICE_AGE_SECONDS`
 * (24h) never blanks out Sunday/Monday volume or 52W High/Low.
 *
 * Synthetic carry-forward rounds live in `[SYNTHETIC_CARRY_ROUND_ID_OFFSET, SYNTHETIC_CARRY_ROUND_ID_END)`
 * and are excluded from the anchor query, and open-tail targets are strictly clamped to
 * `lastReal.updatedAt + 96h - 24h`, so a genuinely dead feed ALWAYS fails closed past 96h across
 * repeated worker ticks.
 */
async function bridgeMarketClosureGaps(
  pool: Pool,
  chainId: number,
  feedAddress: string,
  symbol: string,
  nowSeconds: number,
  deps: StockReferenceDeps,
  cachedLocate: BlockLocate,
  avoidCanonicalBlocks: boolean,
): Promise<number> {
  const since = nowSeconds - HISTORY_SECONDS;
  // Exclude synthetic carry-forward rounds ([1e13, 2e13)) so repeated ticks can never self-bootstrap
  // a dead feed past CLOSURE_GAP_MAX_SECONDS. Canonical Chainlink phase-encoded IDs (>= 2^64) are kept.
  const rows = (await pool.query<{ updated_at: string | number; answer_raw: string; decimals: number }>(
    `SELECT updated_at, answer_raw::text AS answer_raw, decimals
     FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2 AND updated_at >= $3 AND updated_at <= $4
       AND NOT (round_id >= $5::numeric AND round_id < $6::numeric)
     ORDER BY updated_at ASC`,
    [chainId, feedAddress.toLowerCase(), since, nowSeconds,
      SYNTHETIC_CARRY_ROUND_ID_OFFSET.toString(), SYNTHETIC_CARRY_ROUND_ID_END.toString()],
  )).rows;
  if (rows.length === 0) return 0;

  interface Anchor { updatedAt: number; answerRaw: bigint; decimals: number }
  const anchors: Anchor[] = rows.map((r) => ({
    updatedAt: Number(r.updated_at),
    answerRaw: BigInt(r.answer_raw),
    decimals: Number(r.decimals),
  }));

  const gaps: { start: Anchor; endTime: number; isOpenTail: boolean }[] = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const cur = anchors[i]!;
    const next = anchors[i + 1]!;
    const span = next.updatedAt - cur.updatedAt;
    // Consecutive weekday daily bars (86_400s) already sit within DOWNSTREAM_MAX_PRICE_AGE_SECONDS (86_700s),
    // so interior gaps only need bridging when they exceed downstream freshness (e.g. weekend 48-72h / 24.5h Sat->Sun).
    if (span > DOWNSTREAM_MAX_PRICE_AGE_SECONDS && span <= CLOSURE_GAP_MAX_SECONDS) {
      gaps.push({ start: cur, endTime: next.updatedAt, isOpenTail: false });
    }
  }
  const last = anchors[anchors.length - 1]!;
  const tailSpan = nowSeconds - last.updatedAt;
  if (tailSpan > CLOSURE_GAP_MIN_SECONDS && tailSpan <= CLOSURE_GAP_MAX_SECONDS) {
    gaps.push({ start: last, endTime: nowSeconds, isOpenTail: true });
  }
  if (gaps.length === 0) return 0;

  // Load already-stored synthetic carry-forward round IDs so steady-state ticks never re-locate historical weekends.
  const existingSynthetic = new Set<string>(
    (await pool.query<{ round_id: string }>(
      `SELECT round_id::text AS round_id FROM quote_usd_price_rounds
       WHERE chain_id = $1 AND feed_address = $2 AND updated_at >= $3 AND updated_at <= $4
         AND round_id >= $5::numeric AND round_id < $6::numeric`,
      [chainId, feedAddress.toLowerCase(), since, nowSeconds,
        SYNTHETIC_CARRY_ROUND_ID_OFFSET.toString(), SYNTHETIC_CARRY_ROUND_ID_END.toString()],
    )).rows.map((r) => String(r.round_id)),
  );

  let historyBars: { end: number; bar: StockBar }[] | null = null;
  const loadHistoryBars = async () => {
    if (historyBars !== null) return historyBars;
    try {
      const raw = await fetchBars(deps, symbol, HOURLY_HISTORY);
      historyBars = raw
        .map((bar) => ({ bar, end: Math.floor(Date.parse(bar.begins_at) / 1000) + HOURLY_HISTORY.barSeconds }))
        .filter(({ end }) => end <= nowSeconds)
        .sort((a, b) => a.end - b.end);
    } catch {
      historyBars = [];
    }
    return historyBars;
  };

  const toInsert: PriceRound[] = [];
  const hourlyFloor = nowSeconds - HOURLY_HISTORY_SECONDS;
  for (const gap of gaps) {
    // 1. Collect any real Robinhood 24/7 hourly bars strictly inside this gap (only when gap overlaps the 90d hourly window).
    const bars = gap.endTime > hourlyFloor ? await loadHistoryBars() : [];
    const inGap = bars.filter(({ end }) => end > gap.start.updatedAt && end < gap.endTime);
    const barRounds = await barsToRounds(
      inGap.map((b) => b.bar),
      HOURLY_HISTORY.barSeconds,
      gap.endTime - 1,
      gap.start.updatedAt,
      cachedLocate,
    );
    toInsert.push(...barRounds);

    // 2. Across [gap.start, ...barRounds, gap.endTime], bridge any remaining closed-exchange sub-gaps in (18h, 96h].
    const chain: Anchor[] = [
      gap.start,
      ...barRounds.map((r) => ({ updatedAt: r.updatedAt, answerRaw: r.answerRaw, decimals: r.decimals })),
    ].sort((a, b) => a.updatedAt - b.updatedAt);

    // For an open tail gap, cap synthetic timestamps so downstream freshness (+24h) expires at exact 96h from last real anchor.
    const openTailMaxTarget = gap.start.updatedAt + CLOSURE_GAP_MAX_SECONDS - DOWNSTREAM_MAX_PRICE_AGE_SECONDS;
    const syntheticTargets: { ts: number; answerRaw: bigint; decimals: number; startedAt: number }[] = [];
    for (let i = 0; i < chain.length; i++) {
      const a = chain[i]!;
      const isLastSegment = i + 1 === chain.length;
      const bTime = isLastSegment ? gap.endTime : chain[i + 1]!.updatedAt;
      const subSpan = bTime - a.updatedAt;
      const minGap = gap.isOpenTail && isLastSegment ? CLOSURE_GAP_MIN_SECONDS : DOWNSTREAM_MAX_PRICE_AGE_SECONDS;
      if (subSpan <= minGap || subSpan > CLOSURE_GAP_MAX_SECONDS) continue;
      const maxTarget = gap.isOpenTail && isLastSegment ? Math.min(bTime - 1, openTailMaxTarget) : bTime - 1;
      for (let t = a.updatedAt + CLOSURE_STEP_SECONDS; t <= maxTarget; t += CLOSURE_STEP_SECONDS) {
        if (!existingSynthetic.has((SYNTHETIC_CARRY_ROUND_ID_OFFSET + BigInt(t)).toString())) {
          syntheticTargets.push({ ts: t, answerRaw: a.answerRaw, decimals: a.decimals, startedAt: a.updatedAt });
        }
      }
      const lastEmitted = syntheticTargets[syntheticTargets.length - 1]?.ts ?? a.updatedAt;
      if (gap.isOpenTail && isLastSegment && bTime - lastEmitted > CLOSURE_GAP_MIN_SECONDS && maxTarget > lastEmitted
        && !existingSynthetic.has((SYNTHETIC_CARRY_ROUND_ID_OFFSET + BigInt(maxTarget)).toString())) {
        syntheticTargets.push({ ts: maxTarget, answerRaw: a.answerRaw, decimals: a.decimals, startedAt: a.updatedAt });
      }
    }
    const syntheticRounds = await mapWithConcurrency(syntheticTargets, BAR_LOCATE_CONCURRENCY, async (target) => {
      const located = await cachedLocate(target.ts);
      if (!located) return null;
      return {
        roundId: SYNTHETIC_CARRY_ROUND_ID_OFFSET + BigInt(target.ts),
        answerRaw: target.answerRaw,
        decimals: target.decimals,
        startedAt: target.startedAt,
        updatedAt: target.ts,
        blockNumber: located.block,
        logIndex: MAX_LOG_INDEX,
      } satisfies PriceRound;
    });
    for (const round of syntheticRounds) {
      if (round) toInsert.push(round);
    }
  }

  const finalRounds = avoidCanonicalBlocks ? await filterOutCanonicalBlocks(pool, chainId, feedAddress, toInsert) : toInsert;
  if (finalRounds.length === 0) return 0;
  return upsertPriceRounds(pool, chainId, feedAddress, finalRounds);
}

/**
 * Registers the stock-reference feed of every uncovered tokenized stock (its symbol is in the asset directory and the price API knows it), then
 * stores the rounds of each stock-reference feed: three months of hourly bars the first time, afterwards only the finished 5-minute bars.
 */
export async function syncStockReferenceFeeds(pool: Pool, chainId: number, deps: StockReferenceDeps, now: Date): Promise<StockReferenceReport> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const report: StockReferenceReport = { registered: 0, feeds: 0, inserted: 0 };
  // All Robinhood equities share identical 5-minute / hourly bar timestamps; memoize `locate(ts)`
  // across every feed in this pass, evicting failed/null lookups so transient RPC errors never poison other feeds.
  const locateCache = new Map<number, Promise<{ block: bigint; timestamp: number } | null>>();
  const cachedLocate: BlockLocate = (seconds) => {
    let pending = locateCache.get(seconds);
    if (!pending) {
      pending = deps.locate(seconds)
        .then((hit) => { if (hit === null) locateCache.delete(seconds); return hit; })
        .catch(() => { locateCache.delete(seconds); return null; });
      locateCache.set(seconds, pending);
    }
    return pending;
  };

  // Weekend / holiday market-hours continuity for Chainlink 24/5 tokenized-equity feeds:
  // Run FIRST (only ~5 feeds, e.g. NVDA, AMZN, SPY, TSM, PLTR) so major equity-paired launches
  // never wait behind ~74 lower-volume stock-reference feeds when Chainlink pauses over weekends.
  // Only activates when the feed's newest stored non-synthetic round is >12h old so live weekday
  // Chainlink rounds remain 100% authoritative and untouched during 24/5 market hours.
  const WEEKEND_FALLBACK_STALE_SECONDS = 12 * 3600;
  const staleAggregatorFeeds = await pool.query(
    `SELECT f.quote_asset_address, f.feed_address,
            COALESCE((SELECT max(r.updated_at) FROM quote_usd_price_rounds r
              WHERE r.chain_id = f.chain_id AND r.feed_address = f.feed_address
                AND NOT (r.round_id >= $4::numeric AND r.round_id < $5::numeric)), 0) AS newest
     FROM quote_usd_feeds f
     WHERE f.chain_id = $1
       AND f.discovery_source NOT IN ($2, $3)
       AND f.verification_status = 'verified'`,
    [chainId, STOCK_REFERENCE_SOURCE, DERIVED_POOL_SOURCE,
      SYNTHETIC_CARRY_ROUND_ID_OFFSET.toString(), SYNTHETIC_CARRY_ROUND_ID_END.toString()],
  );
  for (const row of staleAggregatorFeeds.rows as { quote_asset_address: string; feed_address: string; newest: string | number }[]) {
    try {
      const newest = Number(row.newest);
      const symbol = await deps.symbolOf(row.quote_asset_address);
      if (!symbol || !SAFE_SYMBOL_PATTERN.test(symbol)) continue;
      let added = 0;
      if (newest === 0 || nowSeconds - newest > WEEKEND_FALLBACK_STALE_SECONDS) {
        const from = Math.max(newest, nowSeconds - HOURLY_WEEK.lookbackSeconds);
        const hourlyBars = await fetchBars(deps, symbol, HOURLY_WEEK);
        const hourlyRounds = await barsToRounds(hourlyBars, HOURLY_WEEK.barSeconds, nowSeconds, from, cachedLocate);
        const recentBars = await fetchBars(deps, symbol, RECENT_DAY);
        const latestFinished5m = recentBars.filter((b) => Math.floor(Date.parse(b.begins_at) / 1000) + RECENT_DAY.barSeconds <= nowSeconds).slice(-1);
        const latestFrom = hourlyRounds.length > 0 ? Math.max(from, hourlyRounds[hourlyRounds.length - 1]!.updatedAt) : from;
        const latest5mRounds = await barsToRounds(latestFinished5m, RECENT_DAY.barSeconds, nowSeconds, latestFrom, cachedLocate);
        const rounds = await filterOutCanonicalBlocks(pool, chainId, row.feed_address, [...hourlyRounds, ...latest5mRounds]);
        if (rounds.length > 0) {
          added += await upsertPriceRounds(pool, chainId, row.feed_address, rounds);
        }
      }
      added += await bridgeMarketClosureGaps(pool, chainId, row.feed_address, symbol, nowSeconds, deps, cachedLocate, true);
      if (added > 0) {
        report.feeds += 1;
        report.inserted += added;
      }
    } catch {
      // Per-feed isolation: a transient HTTP/RPC failure on one ticker must not abort remaining feeds.
    }
  }

  for (const address of await uncoveredQuoteAssets(pool, chainId)) {
    try {
      const symbol = await deps.symbolOf(address);
      if (!symbol || !SAFE_SYMBOL_PATTERN.test(symbol)) continue;
      // Only a symbol the price API actually serves is registered; the directory also lists assets without a stock behind them.
      if ((await fetchBars(deps, symbol, RECENT_DAY)).length === 0 && (await fetchBars(deps, symbol, RECENT_WEEK)).length === 0) continue;
      await upsertQuoteFeed(pool, { chainId, quoteAssetAddress: address as Address, feedAddress: address as Address, aggregatorAddress: null,
        discoverySource: STOCK_REFERENCE_SOURCE, verificationStatus: 'verified', now });
      report.registered += 1;
    } catch {
      // Unsupported ticker (HTTP 400/404) or transient error: skip without aborting remaining discovery or sync.
    }
  }

  const feeds = await pool.query(
    `SELECT f.quote_asset_address, f.feed_address,
            COALESCE((SELECT min(r.updated_at) FROM quote_usd_price_rounds r WHERE r.chain_id = f.chain_id AND r.feed_address = f.feed_address
              AND NOT (r.round_id >= $3::numeric AND r.round_id < $4::numeric)), 0) AS oldest,
            COALESCE((SELECT max(r.updated_at) FROM quote_usd_price_rounds r WHERE r.chain_id = f.chain_id AND r.feed_address = f.feed_address
              AND NOT (r.round_id >= $3::numeric AND r.round_id < $4::numeric)), 0) AS newest,
            (SELECT min(t.timestamp) FROM trades t WHERE t.chain_id = f.chain_id AND t.quote_asset_address = f.quote_asset_address) AS first_trade
     FROM quote_usd_feeds f
     WHERE f.chain_id = $1 AND f.discovery_source = $2 AND f.verification_status = 'verified'`,
    [chainId, STOCK_REFERENCE_SOURCE, SYNTHETIC_CARRY_ROUND_ID_OFFSET.toString(), SYNTHETIC_CARRY_ROUND_ID_END.toString()]);
  for (const row of feeds.rows as { quote_asset_address: string; feed_address: string; oldest: string | number; newest: string | number; first_trade: string | number | null }[]) {
    try {
      const symbol = await deps.symbolOf(row.quote_asset_address);
      if (!symbol || !SAFE_SYMBOL_PATTERN.test(symbol)) continue;
      report.feeds += 1;
      const oldest = Number(row.oldest);
      const newest = Number(row.newest);
      // History reaches back to a day before the first trade that needs a price, up to 1 year (daily bars for >90d,
      // hourly bars within 90d, 5-minute bars for recent trades). When an older trade shows up later, the next pass extends back to it.
      const needFrom = Math.max(nowSeconds - HISTORY_SECONDS, (row.first_trade === null ? nowSeconds : Number(row.first_trade)) - 86_400);
      const hourlyFloor = nowSeconds - HOURLY_HISTORY_SECONDS;
      const store = async (window: Window, from: number, to: number) => {
        const bars = (await fetchBars(deps, symbol, window)).filter((bar) => {
          const end = Math.floor(Date.parse(bar.begins_at) / 1000) + window.barSeconds;
          return end <= to;
        });
        report.inserted += await upsertPriceRounds(pool, chainId, row.feed_address, await barsToRounds(bars, window.barSeconds, nowSeconds, from, cachedLocate));
      };
      if (needFrom < hourlyFloor && (oldest === 0 || oldest > needFrom + 2 * 86_400)) {
        const dailyTo = oldest === 0 ? hourlyFloor : Math.min(oldest, hourlyFloor);
        if (dailyTo > needFrom) await store(DAILY_YEAR, needFrom, dailyTo);
      }
      const hourlyFrom = Math.max(needFrom, hourlyFloor);
      if (oldest === 0 || oldest > hourlyFrom + 2 * 3600) {
        const hourlyTo = oldest === 0 ? nowSeconds : oldest;
        if (hourlyTo > hourlyFrom) await store(HOURLY_HISTORY, hourlyFrom, hourlyTo);
      }
      const recent = newest > 0 && nowSeconds - newest > 6 * 3600 ? RECENT_WEEK : RECENT_DAY;
      await store(recent, Math.max(newest, needFrom, nowSeconds - recent.lookbackSeconds), nowSeconds);
      report.inserted += await bridgeMarketClosureGaps(pool, chainId, row.feed_address, symbol, nowSeconds, deps, cachedLocate, false);
    } catch {
      // Per-feed isolation: a transient HTTP/RPC failure on one stock feed must not starve others.
    }
  }
  return report;
}
