import type { Pool } from 'pg';
import { mapWithConcurrency } from '../../indexer/concurrency.js';
import { formatPriceRational } from '../price.js';
import { isAggregatorBackfillableFeed, resolveVerifiedFeed, type QuoteFeed } from './feedRegistry.js';
import { findRoundAtOrBefore, findRoundsAtOrBeforeBatch, type PriceRound } from './priceRounds.js';
import { findCompletedRoundBackfillCoverageBatch, hasCompletedRoundBackfillCovering } from './priceJobStore.js';

// Same conservative ceiling as the existing latest-price reader (be/src/market/usdPricing.ts) —
// a round older than this at the TRADE's own timestamp (not "now") is rejected, never fabricated.
// Exported so roundBackfill.ts can size its lookback window to exactly this: fetching a
// predecessor round older than this would be pointless, since it could never be selected anyway.
export const MAX_PRICE_AGE_SECONDS = 24 * 60 * 60;

export type TradeUsdValuation = { status: 'priced'; usdValue: string } | { status: 'pending' } | { status: 'unavailable' };

export interface TradeForValuation {
  timestamp: number; quoteAmountRaw: bigint; quoteAssetDecimals: number | null; blockNumber: bigint; logIndex: number;
}

export interface BatchTradeValuationEntry {
  chainId: number;
  quoteAssetAddress: string | null;
  trade: TradeForValuation;
}

function exactTradeUsd(quoteAmountRaw: bigint, quoteAssetDecimals: number, round: PriceRound): string {
  if (quoteAmountRaw === 0n || round.answerRaw <= 0n) return '0';
  const denominator = 10n ** BigInt(quoteAssetDecimals + round.decimals);
  return formatPriceRational(quoteAmountRaw * round.answerRaw, denominator, 18, 8);
}

function isUsableRound(tradeTimestamp: number, round: PriceRound | null): round is PriceRound {
  if (!round || round.answerRaw <= 0n) return false;
  const ageSeconds = tradeTimestamp - round.updatedAt;
  return ageSeconds >= 0 && ageSeconds <= MAX_PRICE_AGE_SECONDS;
}

export async function valueTradeUsd(pool: Pool, chainId: number, quoteAssetAddress: string, trade: TradeForValuation): Promise<TradeUsdValuation> {
  // A near-realtime-synced launch's quote asset decimals may still be unresolved (core-metadata
  // enrichment pending) — no price_jobs backfill can ever produce this value, so it's unavailable
  // now rather than pending forever.
  if (trade.quoteAssetDecimals === null) return { status: 'unavailable' };
  const feed = await resolveVerifiedFeed(pool, chainId, quoteAssetAddress);
  if (!feed) return { status: 'unavailable' };
  const round = await findRoundAtOrBefore(pool, chainId, feed.feedAddress, trade.blockNumber, trade.logIndex);
  // No round at all, or the best one found is stale: `pending` only means "backfill may still
  // find something fresher" — once a completed round_backfill job's range has already covered
  // this trade's own timestamp (its internal 24h lookback necessarily searched the same window a
  // fresh round would need to be in), there is nothing left to wait for, so it's `unavailable`,
  // not `pending` forever (final review, Important 6).
  if (!isUsableRound(trade.timestamp, round)) {
    // Non-aggregator feeds (stock-reference, derived-pool) have no Chainlink round_backfill job;
    // when no usable round exists for the trade, report 'unavailable' immediately rather than 'pending' forever.
    if (!isAggregatorBackfillableFeed(feed)) return { status: 'unavailable' };
    const covered = await hasCompletedRoundBackfillCovering(pool, chainId, feed.feedAddress, trade.timestamp, trade.timestamp);
    return { status: covered ? 'unavailable' : 'pending' };
  }
  return { status: 'priced', usdValue: exactTradeUsd(trade.quoteAmountRaw, trade.quoteAssetDecimals, round) };
}

/**
 * Batched equivalent of `valueTradeUsd` that resolves each distinct `(chainId, quoteAssetAddress)`
 * feed once and fetches all historical oracle rounds + backfill-coverage checks in 1–2 SQL queries
 * per feed instead of O(N) queries per page.
 */
export async function valueTradesUsdBatch(
  pool: Pool,
  entries: readonly BatchTradeValuationEntry[],
  preloadedFeeds?: ReadonlyMap<string, QuoteFeed | null>,
): Promise<TradeUsdValuation[]> {
  if (entries.length === 0) return [];
  const results = new Array<TradeUsdValuation>(entries.length).fill({ status: 'unavailable' });

  // Group eligible entries by (chainId, lowercased quoteAssetAddress).
  const groups = new Map<string, { chainId: number; quoteAssetAddress: string; indexes: number[] }>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.trade.quoteAssetDecimals === null || !entry.quoteAssetAddress) continue;
    const addr = entry.quoteAssetAddress.toLowerCase();
    const key = `${entry.chainId}:${addr}`;
    let group = groups.get(key);
    if (!group) {
      group = { chainId: entry.chainId, quoteAssetAddress: addr, indexes: [] };
      groups.set(key, group);
    }
    group.indexes.push(i);
  }
  if (groups.size === 0) return results;

  // Resolve each distinct feed once (reusing caller-preloaded feeds when provided and chain-matched).
  const feedByGroup = new Map<string, QuoteFeed | null>();
  await mapWithConcurrency([...groups.entries()], 8, async ([key, group]) => {
    if (preloadedFeeds?.has(key)) {
      feedByGroup.set(key, preloadedFeeds.get(key) ?? null);
    } else if (preloadedFeeds?.has(group.quoteAssetAddress)) {
      const candidate = preloadedFeeds.get(group.quoteAssetAddress) ?? null;
      if (candidate === null || candidate.chainId === group.chainId) {
        feedByGroup.set(key, candidate);
      } else {
        feedByGroup.set(key, await resolveVerifiedFeed(pool, group.chainId, group.quoteAssetAddress));
      }
    } else {
      feedByGroup.set(key, await resolveVerifiedFeed(pool, group.chainId, group.quoteAssetAddress));
    }
  });

  // Batch-query oracle rounds per feed with bounded concurrency.
  await mapWithConcurrency([...groups.entries()], 8, async ([key, group]) => {
    const feed = feedByGroup.get(key);
    if (!feed) return;
    const positions = group.indexes.map((idx) => ({
      blockNumber: entries[idx]!.trade.blockNumber,
      logIndex: entries[idx]!.trade.logIndex,
    }));
    const rounds = await findRoundsAtOrBeforeBatch(pool, group.chainId, feed.feedAddress, positions);
    const missingIndexes: number[] = [];
    for (let j = 0; j < group.indexes.length; j += 1) {
      const idx = group.indexes[j]!;
      const trade = entries[idx]!.trade;
      const round = rounds[j] ?? null;
      if (isUsableRound(trade.timestamp, round)) {
        results[idx] = { status: 'priced', usdValue: exactTradeUsd(trade.quoteAmountRaw, trade.quoteAssetDecimals!, round) };
      } else {
        missingIndexes.push(idx);
      }
    }
    if (missingIndexes.length > 0) {
      if (!isAggregatorBackfillableFeed(feed)) {
        for (const idx of missingIndexes) results[idx] = { status: 'unavailable' };
      } else {
        const covered = await findCompletedRoundBackfillCoverageBatch(
          pool, group.chainId, feed.feedAddress, missingIndexes.map((idx) => entries[idx]!.trade.timestamp),
        );
        for (let j = 0; j < missingIndexes.length; j += 1) {
          results[missingIndexes[j]!] = { status: covered[j] ? 'unavailable' : 'pending' };
        }
      }
    }
  });

  return results;
}
