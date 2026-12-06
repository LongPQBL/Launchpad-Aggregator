import type { Pool } from 'pg';
import { zeroAddress, type Address } from 'viem';
import { poolPriceRational } from '../../pools/valuation.js';
import { parseRawBigInt } from '../price.js';
import { upsertPriceRounds, type PriceRound } from './priceRounds.js';
import { MAX_PRICE_AGE_SECONDS } from './tradeValuation.js';

// Intermediate-hop (Tier-1) USD valuation: a token that has no direct on-chain oracle or stock-reference
// feed can be valued in USD through its canonical liquid venue against a Tier-0 direct oracle asset
// (e.g. ZZZ -> ETH -> USD, PONS -> WETH/USDG -> USD). Rounds are written into `quote_usd_price_rounds`
// at 18 decimals under `discovery_source = 'derived-pool'` so downstream TVL, 24h/30d volume, pool
// history, candles, and global transactions value token-to-token pairs with exact BigInt math.
//
// Guardrails:
// - Strictly 1-hop: ONLY reads Tier-0 direct feeds (`discovery_source <> 'derived-pool'`), never
//   derives from another derived feed (prevents circularity and multi-hop compounding error).
// - Never overwrites a Tier-0 direct feed (`ON CONFLICT DO NOTHING`), and downstream pool/quote
//   selectors always prefer a Tier-0 direct feed over a Tier-1 derived feed.
// - Anti-manipulation floor: non-official pools must have verified `tvl_usd >= minRefTvlUsd` ($100).
// - Zero lookahead bias: every round at `(block, logIndex)` uses only reference trades and Tier-0
//   oracle rounds at `<= (block, logIndex)`.
export const DERIVED_POOL_SOURCE = 'derived-pool';
export const DERIVED_PRICE_DECIMALS = 18;
export const MIN_DERIVED_REF_TVL_USD = 100;

const DERIVED_SCALE = 10n ** BigInt(DERIVED_PRICE_DECIMALS);
// Reject drained/broken AMM extreme-tick artifacts (e.g. sqrtPriceX96 pinned at MAX_SQRT_PRICE => >$1e30/token).
// $1,000,000,000,000 ($1T) per whole token at 18 decimals leaves huge headroom above real assets while blocking overflow/tick artifacts.
const MAX_DERIVED_USD_ANSWER_RAW = 10n ** 30n;
const MAX_TRADES_PER_FEED_TICK = 4_000;
const MAX_HEARTBEAT_ROUNDS_PER_TICK = 200;
const HEARTBEAT_LOG_INDEX_OFFSET = 500_000;
const GAP_HEARTBEAT_THRESHOLD_SECONDS = Math.floor(MAX_PRICE_AGE_SECONDS / 2);

export function isDirectOracleFeed(feed: { discoverySource: string }): boolean {
  return feed.discoverySource !== DERIVED_POOL_SOURCE;
}

/**
 * Exact BigInt USD price scaled by `10^18` from an asset's rational price in a quote asset
 * (`priceNum / priceDen`, human-unit ratio already decimals-adjusted) multiplied by the quote
 * asset's Tier-0 oracle round (`quoteRoundAnswerRaw / 10^quoteRoundDecimals`).
 * Rounds down (conservative floor); returns null on non-positive, invalid, or extreme drained-tick inputs.
 */
export function computeDerivedUsdAnswerRaw(
  priceNum: bigint,
  priceDen: bigint,
  quoteRoundAnswerRaw: bigint,
  quoteRoundDecimals: number,
): bigint | null {
  if (priceNum <= 0n || priceDen <= 0n || quoteRoundAnswerRaw <= 0n) return null;
  if (!Number.isInteger(quoteRoundDecimals) || quoteRoundDecimals < 0 || quoteRoundDecimals > 255) return null;
  const num = priceNum * quoteRoundAnswerRaw * DERIVED_SCALE;
  const den = priceDen * (10n ** BigInt(quoteRoundDecimals));
  const answer = num / den;
  return answer > 0n && answer <= MAX_DERIVED_USD_ANSWER_RAW ? answer : null;
}

export interface DerivedReferenceDeps {
  decimalsOf(address: string): Promise<number | null>;
  minRefTvlUsd?: number;
}

export interface DerivedReferenceReport {
  registered: number;
  feeds: number;
  inserted: number;
}

type ReferenceVenue =
  | {
    kind: 'launch';
    tokenAddress: string;
    quoteFeedAddress: string;
    tokenDecimals: number;
    quoteDecimals: number;
  }
  | {
    kind: 'pool';
    tokenAddress: string;
    protocol: string;
    poolId: string;
    tokenIsCurrency0: boolean;
    quoteAddress: string;
    quoteFeedAddress: string;
    tokenDecimals: number;
    quoteDecimals: number;
  };

// Tokens appearing in a verified pool where NEITHER side has a Tier-0 direct oracle feed, or used as
// a launch quote asset without a Tier-0 direct oracle feed.
async function findUnpricedBridgeCandidates(pool: Pool, chainId: number): Promise<string[]> {
  const result = await pool.query<{ address: string }>(
    `WITH direct_feeds AS (
       SELECT quote_asset_address FROM quote_usd_feeds
       WHERE chain_id = $1 AND verification_status = 'verified' AND discovery_source <> $2
     ),
     unpriced_pools AS (
       SELECT currency0, currency1 FROM pool_catalog p
       WHERE p.chain_id = $1 AND p.verified = true
         AND NOT EXISTS (SELECT 1 FROM direct_feeds d WHERE d.quote_asset_address = p.currency0)
         AND NOT EXISTS (SELECT 1 FROM direct_feeds d WHERE d.quote_asset_address = p.currency1)
     )
     SELECT DISTINCT address FROM (
       SELECT currency0 AS address FROM unpriced_pools
       UNION SELECT currency1 AS address FROM unpriced_pools
       UNION SELECT quote_asset_address AS address FROM launches
         WHERE chain_id = $1
           AND NOT EXISTS (SELECT 1 FROM direct_feeds d WHERE d.quote_asset_address = launches.quote_asset_address)
     ) c
     WHERE address <> $3
       AND NOT EXISTS (SELECT 1 FROM direct_feeds d WHERE d.quote_asset_address = c.address)`,
    [chainId, DERIVED_POOL_SOURCE, zeroAddress],
  );
  return result.rows.map((row) => row.address.toLowerCase());
}

async function resolveReferenceVenue(
  pool: Pool,
  chainId: number,
  tokenAddress: string,
  deps: DerivedReferenceDeps,
): Promise<ReferenceVenue | null> {
  const token = tokenAddress.toLowerCase();
  const minRefTvlUsd = deps.minRefTvlUsd ?? MIN_DERIVED_REF_TVL_USD;

  // Priority 1: Active official launch venue paired with a Tier-0 direct oracle quote asset that has >= 1 priced trade.
  const launch = await pool.query<{
    token_decimals: number;
    quote_asset_decimals: number;
    feed_address: string;
  }>(
    `SELECT l.token_decimals, l.quote_asset_decimals, f.feed_address
     FROM launches l
     JOIN quote_usd_feeds f ON f.chain_id = l.chain_id AND f.quote_asset_address = l.quote_asset_address
       AND f.verification_status = 'verified' AND f.discovery_source <> $3
     WHERE l.chain_id = $1 AND l.token_address = $2
       AND l.lifecycle_status IN ('trading', 'graduated')
       AND l.token_decimals IS NOT NULL AND l.quote_asset_decimals IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM trades t JOIN venues v ON v.id = t.venue_id
         WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address AND v.official = true
           AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL
         LIMIT 1
       )
     LIMIT 1`,
    [chainId, token, DERIVED_POOL_SOURCE],
  );
  const launchRow = launch.rows[0];
  if (launchRow) {
    return {
      kind: 'launch',
      tokenAddress: token,
      quoteFeedAddress: launchRow.feed_address.toLowerCase(),
      tokenDecimals: Number(launchRow.token_decimals),
      quoteDecimals: Number(launchRow.quote_asset_decimals),
    };
  }

  // Priority 2: Deepest verified pool paired with a Tier-0 direct oracle asset whose verified TVL >= minRefTvlUsd.
  const poolRef = await pool.query<{
    protocol: string;
    pool_id: string;
    currency0: string;
    currency1: string;
    quote_address: string;
    feed_address: string;
  }>(
    `SELECT p.protocol, p.pool_id, p.currency0, p.currency1,
       CASE WHEN p.currency0 = $2 THEN p.currency1 ELSE p.currency0 END AS quote_address,
       f.feed_address
     FROM pool_members m
     JOIN pool_catalog p ON p.chain_id = m.chain_id AND p.protocol = m.protocol AND p.pool_id = m.pool_id
       AND p.verified = true
     JOIN quote_usd_feeds f ON f.chain_id = p.chain_id
       AND f.quote_asset_address = CASE WHEN p.currency0 = $2 THEN p.currency1 ELSE p.currency0 END
       AND f.verification_status = 'verified' AND f.discovery_source <> $3
     JOIN LATERAL (
       SELECT tvl_usd FROM pool_tvl_snapshots s
       WHERE s.chain_id = p.chain_id AND s.protocol = p.protocol AND s.pool_id = p.pool_id AND s.tvl_usd IS NOT NULL
       ORDER BY s.captured_at DESC LIMIT 1
     ) snap ON snap.tvl_usd::numeric >= $4
     WHERE m.chain_id = $1 AND m.token_address = $2
       AND EXISTS (
         SELECT 1 FROM pool_trades pt
         WHERE pt.chain_id = p.chain_id AND pt.protocol = p.protocol AND pt.pool_id = p.pool_id
         LIMIT 1
       )
     ORDER BY snap.tvl_usd::numeric DESC
     LIMIT 1`,
    [chainId, token, DERIVED_POOL_SOURCE, minRefTvlUsd],
  );
  const poolRow = poolRef.rows[0];
  if (!poolRow) return null;
  const [tokenDecimals, quoteDecimals] = await Promise.all([
    deps.decimalsOf(token),
    deps.decimalsOf(poolRow.quote_address),
  ]);
  if (tokenDecimals === null || quoteDecimals === null) return null;
  return {
    kind: 'pool',
    tokenAddress: token,
    protocol: poolRow.protocol,
    poolId: poolRow.pool_id,
    tokenIsCurrency0: poolRow.currency0.toLowerCase() === token,
    quoteAddress: poolRow.quote_address.toLowerCase(),
    quoteFeedAddress: poolRow.feed_address.toLowerCase(),
    tokenDecimals,
    quoteDecimals,
  };
}

function derivedRoundId(blockNumber: bigint, logIndex: number): bigint {
  // Deterministic unique monotonic key for (blockNumber, logIndex):
  // - trade rounds use logIndex in [0, 499_999]
  // - heartbeat rounds use logIndex in [500_000, 999_999]
  return blockNumber * 1_000_000n + BigInt(Math.max(0, Math.min(999_999, logIndex)));
}

async function readConfirmedVenueHead(pool: Pool, chainId: number, venue: ReferenceVenue): Promise<bigint | null> {
  if (venue.kind === 'launch') {
    const cursorRes = await pool.query<{ head: string | null }>(
      `SELECT MIN(max_wm)::text AS head FROM (
         SELECT MAX(processed_watermark) AS max_wm
         FROM envio_sync_cursors
         WHERE chain_id = $1 AND stream IN ('v1-swap', 'v2-curve', 'v4-swap')
         GROUP BY stream
       ) s`,
      [chainId],
    ).catch(() => ({ rows: [] as { head: string | null }[] }));
    if (cursorRes.rows[0]?.head) return BigInt(cursorRes.rows[0].head);
    const progressRes = await pool.query<{ head: string | null }>(
      `SELECT head_block::text AS head FROM envio_chain_progress WHERE chain_id = $1`,
      [chainId],
    ).catch(() => ({ rows: [] as { head: string | null }[] }));
    return progressRes.rows[0]?.head ? BigInt(progressRes.rows[0].head) : null;
  }
  const stream = venue.protocol === 'uniswap_v4' ? 'swap' : venue.protocol === 'uniswap_v3' ? 'v3_swap' : 'v2_swap';
  const res = await pool.query<{ head: string | null }>(
    `SELECT MAX(processed_watermark)::text AS head FROM pool_sync_cursors WHERE chain_id = $1 AND stream = $2`,
    [chainId, stream],
  ).catch(() => ({ rows: [] as { head: string | null }[] }));
  return res.rows[0]?.head ? BigInt(res.rows[0].head) : null;
}

async function emitGapHeartbeats(
  pool: Pool,
  chainId: number,
  quoteFeedAddress: string,
  fromBlockExclusive: bigint,
  toBlockExclusive: bigint,
  priceNum: bigint,
  priceDen: bigint,
  roundsById: Map<bigint, PriceRound>,
): Promise<void> {
  if (toBlockExclusive <= fromBlockExclusive + 1n) return;
  const quoteUpdates = await pool.query<{
    block_number: string;
    log_index: number;
    updated_at: number;
    answer_raw: string;
    decimals: number;
  }>(
    `SELECT block_number::text AS block_number, log_index, updated_at, answer_raw::text AS answer_raw, decimals
     FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2 AND block_number > $3 AND block_number < $4 AND answer_raw > 0
     ORDER BY block_number ASC, log_index ASC
     LIMIT $5`,
    [chainId, quoteFeedAddress, fromBlockExclusive.toString(), toBlockExclusive.toString(), MAX_HEARTBEAT_ROUNDS_PER_TICK],
  );
  for (const qRow of quoteUpdates.rows) {
    const ans = computeDerivedUsdAnswerRaw(priceNum, priceDen, BigInt(qRow.answer_raw), Number(qRow.decimals));
    if (ans === null) continue;
    const blk = BigInt(qRow.block_number);
    const hbLogIdx = HEARTBEAT_LOG_INDEX_OFFSET + Math.max(0, Math.min(499_999, Number(qRow.log_index)));
    const roundId = derivedRoundId(blk, hbLogIdx);
    if (!roundsById.has(roundId)) {
      roundsById.set(roundId, {
        roundId, answerRaw: ans, decimals: DERIVED_PRICE_DECIMALS,
        startedAt: Number(qRow.updated_at), updatedAt: Number(qRow.updated_at),
        blockNumber: blk, logIndex: hbLogIdx,
      });
    }
  }
}

async function computeNewRoundsForVenue(pool: Pool, chainId: number, venue: ReferenceVenue): Promise<PriceRound[]> {
  // Track trade-round progress strictly from trade rounds (`log_index < HEARTBEAT_LOG_INDEX_OFFSET`)
  // so head heartbeat rounds NEVER advance the trade cursor past unprocessed or newly backfilled trades.
  const existing = await pool.query<{ max_all_block: string | null }>(
    `SELECT MAX(block_number)::text AS max_all_block FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2`,
    [chainId, venue.tokenAddress],
  );
  const lastAllStoredBlock = existing.rows[0]?.max_all_block ? BigInt(existing.rows[0].max_all_block) : 0n;
  const roundsById = new Map<bigint, PriceRound>();

  let hasMoreTrades: boolean;
  let lastTradeBlock = 0n;
  let lastPriceNum: bigint | null = null;
  let lastPriceDen: bigint | null = null;
  const gapSegments: { fromBlock: bigint; toBlock: bigint; priceNum: bigint; priceDen: bigint }[] = [];

  if (venue.kind === 'launch') {
    // Select unrecorded official trades whose Tier-0 oracle round is available (covering both new head
    // trades and historical trades whose Tier-0 rounds arrived later via backfill).
    const trades = await pool.query<{
      block_number: string;
      log_index: number;
      timestamp: number;
      price_numerator_raw: string;
      price_denominator_raw: string;
      answer_raw: string;
      decimals: number;
      updated_at: number;
    }>(
      `SELECT t.block_number::text AS block_number, t.log_index, t.timestamp,
         t.price_numerator_raw::text AS price_numerator_raw,
         t.price_denominator_raw::text AS price_denominator_raw,
         r.answer_raw::text AS answer_raw, r.decimals, r.updated_at
       FROM trades t
       JOIN venues v ON v.id = t.venue_id AND v.official = true
       JOIN LATERAL (
         SELECT answer_raw, decimals, updated_at FROM quote_usd_price_rounds
         WHERE chain_id = $1 AND feed_address = $3 AND (block_number, log_index) <= (t.block_number, t.log_index)
         ORDER BY block_number DESC, log_index DESC LIMIT 1
       ) r ON r.answer_raw > 0 AND t.timestamp - r.updated_at >= 0 AND t.timestamp - r.updated_at <= $4
       WHERE t.chain_id = $1 AND t.token_address = $2
         AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM quote_usd_price_rounds qr
           WHERE qr.chain_id = $1 AND qr.feed_address = $2
             AND qr.block_number = t.block_number
             AND qr.log_index = LEAST(GREATEST(t.log_index, 0), 499999)
         )
       ORDER BY t.block_number ASC, t.log_index ASC
       LIMIT $5`,
      [chainId, venue.tokenAddress, venue.quoteFeedAddress, MAX_PRICE_AGE_SECONDS, MAX_TRADES_PER_FEED_TICK],
    );
    hasMoreTrades = trades.rows.length >= MAX_TRADES_PER_FEED_TICK;
    let prevTs: number | null = null;
    // `trades.price_numerator_raw / trades.price_denominator_raw` is ALREADY human-decimals-adjusted
    // (quote human units per 1 whole token) across curve, V3, and V4 launch adapters — do NOT re-apply
    // `10^(tokenDecimals - quoteDecimals)`, which would double-scale 18-dec tokens quoted in 6-dec USDG.
    for (const row of trades.rows) {
      const pNum = parseRawBigInt(row.price_numerator_raw);
      const pDen = parseRawBigInt(row.price_denominator_raw);
      const ans = computeDerivedUsdAnswerRaw(pNum, pDen, BigInt(row.answer_raw), Number(row.decimals));
      const blk = BigInt(row.block_number);
      const ts = Number(row.timestamp);
      if (ans === null) continue;
      if (prevTs !== null && lastPriceNum !== null && lastPriceDen !== null && ts - prevTs > GAP_HEARTBEAT_THRESHOLD_SECONDS && blk > lastTradeBlock + 1n) {
        gapSegments.push({ fromBlock: lastTradeBlock, toBlock: blk, priceNum: lastPriceNum, priceDen: lastPriceDen });
      }
      const tradeLogIdx = Math.max(0, Math.min(HEARTBEAT_LOG_INDEX_OFFSET - 1, Number(row.log_index)));
      const roundId = derivedRoundId(blk, tradeLogIdx);
      roundsById.set(roundId, {
        roundId, answerRaw: ans, decimals: DERIVED_PRICE_DECIMALS,
        startedAt: ts, updatedAt: ts,
        blockNumber: blk, logIndex: tradeLogIdx,
      });
      lastTradeBlock = blk;
      lastPriceNum = pNum;
      lastPriceDen = pDen;
      prevTs = ts;
    }
    if (!hasMoreTrades) {
      const latest = await pool.query<{ block_number: string; price_numerator_raw: string; price_denominator_raw: string }>(
        `SELECT t.block_number::text AS block_number,
           t.price_numerator_raw::text AS price_numerator_raw,
           t.price_denominator_raw::text AS price_denominator_raw
         FROM trades t JOIN venues v ON v.id = t.venue_id AND v.official = true
         WHERE t.chain_id = $1 AND t.token_address = $2
           AND t.price_numerator_raw IS NOT NULL AND t.price_denominator_raw IS NOT NULL
         ORDER BY t.block_number DESC, t.log_index DESC LIMIT 1`,
        [chainId, venue.tokenAddress],
      );
      const r = latest.rows[0];
      if (r && BigInt(r.block_number) >= lastTradeBlock) {
        lastTradeBlock = BigInt(r.block_number);
        lastPriceNum = parseRawBigInt(r.price_numerator_raw);
        lastPriceDen = parseRawBigInt(r.price_denominator_raw);
      }
    }
  } else {
    const swaps = await pool.query<{
      block_number: string;
      log_index: number;
      timestamp: number;
      sqrt_price_x96: string;
      answer_raw: string;
      decimals: number;
      updated_at: number;
    }>(
      `SELECT pt.block_number::text AS block_number, pt.log_index, pt.timestamp,
         pt.sqrt_price_x96::text AS sqrt_price_x96,
         r.answer_raw::text AS answer_raw, r.decimals, r.updated_at
       FROM pool_trades pt
       JOIN LATERAL (
         SELECT answer_raw, decimals, updated_at FROM quote_usd_price_rounds
         WHERE chain_id = $1 AND feed_address = $4 AND (block_number, log_index) <= (pt.block_number, pt.log_index)
         ORDER BY block_number DESC, log_index DESC LIMIT 1
       ) r ON r.answer_raw > 0 AND pt.timestamp - r.updated_at >= 0 AND pt.timestamp - r.updated_at <= $5
       WHERE pt.chain_id = $1 AND pt.protocol = $2 AND pt.pool_id = $3
         AND NOT EXISTS (
           SELECT 1 FROM quote_usd_price_rounds qr
           WHERE qr.chain_id = $1 AND qr.feed_address = $6
             AND qr.block_number = pt.block_number
             AND qr.log_index = LEAST(GREATEST(pt.log_index, 0), 499999)
         )
       ORDER BY pt.block_number ASC, pt.log_index ASC
       LIMIT $7`,
      [chainId, venue.protocol, venue.poolId, venue.quoteFeedAddress, MAX_PRICE_AGE_SECONDS, venue.tokenAddress, MAX_TRADES_PER_FEED_TICK],
    );
    hasMoreTrades = swaps.rows.length >= MAX_TRADES_PER_FEED_TICK;
    let prevTs: number | null = null;
    for (const row of swaps.rows) {
      const rational = poolPriceRational(BigInt(row.sqrt_price_x96), venue.tokenDecimals, venue.quoteDecimals, venue.tokenIsCurrency0);
      if (!rational) continue;
      const ans = computeDerivedUsdAnswerRaw(rational.numerator, rational.denominator, BigInt(row.answer_raw), Number(row.decimals));
      const blk = BigInt(row.block_number);
      const ts = Number(row.timestamp);
      if (ans === null) continue;
      if (prevTs !== null && lastPriceNum !== null && lastPriceDen !== null && ts - prevTs > GAP_HEARTBEAT_THRESHOLD_SECONDS && blk > lastTradeBlock + 1n) {
        gapSegments.push({ fromBlock: lastTradeBlock, toBlock: blk, priceNum: lastPriceNum, priceDen: lastPriceDen });
      }
      const tradeLogIdx = Math.max(0, Math.min(HEARTBEAT_LOG_INDEX_OFFSET - 1, Number(row.log_index)));
      const roundId = derivedRoundId(blk, tradeLogIdx);
      roundsById.set(roundId, {
        roundId, answerRaw: ans, decimals: DERIVED_PRICE_DECIMALS,
        startedAt: ts, updatedAt: ts,
        blockNumber: blk, logIndex: tradeLogIdx,
      });
      lastTradeBlock = blk;
      lastPriceNum = rational.numerator;
      lastPriceDen = rational.denominator;
      prevTs = ts;
    }
    if (!hasMoreTrades) {
      const latest = await pool.query<{ block_number: string; sqrt_price_x96: string }>(
        `SELECT block_number::text AS block_number, sqrt_price_x96::text AS sqrt_price_x96
         FROM pool_trades WHERE chain_id = $1 AND protocol = $2 AND pool_id = $3
         ORDER BY block_number DESC, log_index DESC LIMIT 1`,
        [chainId, venue.protocol, venue.poolId],
      );
      const r = latest.rows[0];
      if (r && BigInt(r.block_number) >= lastTradeBlock) {
        const rational = poolPriceRational(BigInt(r.sqrt_price_x96), venue.tokenDecimals, venue.quoteDecimals, venue.tokenIsCurrency0);
        if (rational) {
          lastTradeBlock = BigInt(r.block_number);
          lastPriceNum = rational.numerator;
          lastPriceDen = rational.denominator;
        }
      }
    }
  }

  // Emit intermediate gap heartbeats strictly inside (prevTradeBlock, currTradeBlock) using prevTrade's
  // spot price so long quiet periods (>12h) between consecutive historical trades never leave >24h gaps.
  for (const seg of gapSegments.slice(0, 16)) {
    await emitGapHeartbeats(pool, chainId, venue.quoteFeedAddress, seg.fromBlock, seg.toBlock, seg.priceNum, seg.priceDen, roundsById);
  }

  // Head heartbeat refresh: ONLY once all available trades are drained (`!hasMoreTrades`), and capped at
  // the venue's confirmed sync watermark (and strictly below any newer unpriced launch trade) so a head
  // heartbeat never jumps ahead of Envio sync or curvePricing with a stale spot price.
  if (!hasMoreTrades && lastPriceNum !== null && lastPriceDen !== null && lastTradeBlock > 0n) {
    const confirmedHead = await readConfirmedVenueHead(pool, chainId, venue);
    let upperBlock: bigint | null = confirmedHead;
    if (venue.kind === 'launch') {
      const unpriced = await pool.query<{ min_block: string | null }>(
        `SELECT MIN(t.block_number)::text AS min_block
         FROM trades t JOIN venues v ON v.id = t.venue_id AND v.official = true
         WHERE t.chain_id = $1 AND t.token_address = $2 AND t.block_number > $3
           AND (t.price_numerator_raw IS NULL OR t.price_denominator_raw IS NULL)`,
        [chainId, venue.tokenAddress, lastTradeBlock.toString()],
      );
      const minUnpriced = unpriced.rows[0]?.min_block ? BigInt(unpriced.rows[0].min_block) : null;
      if (minUnpriced !== null) {
        const beforeUnpriced = minUnpriced - 1n;
        upperBlock = upperBlock === null || beforeUnpriced < upperBlock ? beforeUnpriced : upperBlock;
      }
    }
    const floorBlock = lastAllStoredBlock > lastTradeBlock ? lastAllStoredBlock : lastTradeBlock;
    if (upperBlock === null || upperBlock > floorBlock) {
      const quoteUpdates = await pool.query<{
        block_number: string;
        log_index: number;
        updated_at: number;
        answer_raw: string;
        decimals: number;
      }>(
        upperBlock !== null
          ? `SELECT block_number::text AS block_number, log_index, updated_at, answer_raw::text AS answer_raw, decimals
             FROM quote_usd_price_rounds
             WHERE chain_id = $1 AND feed_address = $2 AND block_number > $3 AND block_number <= $4 AND answer_raw > 0
             ORDER BY block_number ASC, log_index ASC
             LIMIT $5`
          : `SELECT block_number::text AS block_number, log_index, updated_at, answer_raw::text AS answer_raw, decimals
             FROM quote_usd_price_rounds
             WHERE chain_id = $1 AND feed_address = $2 AND block_number > $3 AND answer_raw > 0
             ORDER BY block_number ASC, log_index ASC
             LIMIT $4`,
        upperBlock !== null
          ? [chainId, venue.quoteFeedAddress, floorBlock.toString(), upperBlock.toString(), MAX_HEARTBEAT_ROUNDS_PER_TICK]
          : [chainId, venue.quoteFeedAddress, floorBlock.toString(), MAX_HEARTBEAT_ROUNDS_PER_TICK],
      );
      for (const qRow of quoteUpdates.rows) {
        const ans = computeDerivedUsdAnswerRaw(lastPriceNum, lastPriceDen, BigInt(qRow.answer_raw), Number(qRow.decimals));
        if (ans === null) continue;
        const blk = BigInt(qRow.block_number);
        const hbLogIdx = HEARTBEAT_LOG_INDEX_OFFSET + Math.max(0, Math.min(499_999, Number(qRow.log_index)));
        const roundId = derivedRoundId(blk, hbLogIdx);
        if (!roundsById.has(roundId)) {
          roundsById.set(roundId, {
            roundId, answerRaw: ans, decimals: DERIVED_PRICE_DECIMALS,
            startedAt: Number(qRow.updated_at), updatedAt: Number(qRow.updated_at),
            blockNumber: blk, logIndex: hbLogIdx,
          });
        }
      }
    }
  }

  return [...roundsById.values()];
}

/**
 * Discovers bridge tokens in unpriced token-to-token pools/launches that have a verified Tier-0
 * reference venue, registers them under `discovery_source = 'derived-pool'` (never overwriting any
 * direct oracle), and writes their exact 18-decimal BigInt historical + heartbeat USD rounds into
 * `quote_usd_price_rounds`.
 */
export async function syncDerivedReferenceFeeds(
  pool: Pool,
  chainId: number,
  deps: DerivedReferenceDeps,
  now: Date,
): Promise<DerivedReferenceReport> {
  const report: DerivedReferenceReport = { registered: 0, feeds: 0, inserted: 0 };

  const candidates = await findUnpricedBridgeCandidates(pool, chainId);
  const venuesByToken = new Map<string, ReferenceVenue>();

  for (const address of candidates) {
    const venue = await resolveReferenceVenue(pool, chainId, address, deps);
    if (!venue) continue;
    venuesByToken.set(address, venue);
    const inserted = await pool.query(
      `INSERT INTO quote_usd_feeds (chain_id, quote_asset_address, feed_address, aggregator_address, discovery_source, verification_status, last_checked_at)
       VALUES ($1, $2, $2, NULL, $3, 'verified', $4)
       ON CONFLICT (chain_id, quote_asset_address) DO NOTHING`,
      [chainId, address as Address, DERIVED_POOL_SOURCE, now],
    );
    if ((inserted.rowCount ?? 0) > 0) report.registered += 1;
  }

  const derivedFeeds = await pool.query<{ quote_asset_address: string }>(
    `SELECT quote_asset_address FROM quote_usd_feeds
     WHERE chain_id = $1 AND discovery_source = $2 AND verification_status = 'verified'`,
    [chainId, DERIVED_POOL_SOURCE],
  );
  for (const row of derivedFeeds.rows) {
    const token = row.quote_asset_address.toLowerCase();
    const venue = venuesByToken.get(token) ?? await resolveReferenceVenue(pool, chainId, token, deps);
    if (!venue) continue;
    report.feeds += 1;
    const rounds = await computeNewRoundsForVenue(pool, chainId, venue);
    if (rounds.length > 0) {
      report.inserted += await upsertPriceRounds(pool, chainId, token, rounds);
    }
  }
  return report;
}
