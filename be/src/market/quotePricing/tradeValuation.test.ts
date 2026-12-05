import { describe, expect, it, vi } from 'vitest';
import * as feedRegistry from './feedRegistry.js';
import * as priceRounds from './priceRounds.js';
import * as priceJobStore from './priceJobStore.js';
import { valueTradesUsdBatch, valueTradeUsd } from './tradeValuation.js';

vi.mock('./feedRegistry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./feedRegistry.js')>();
  return { ...actual, resolveVerifiedFeed: vi.fn(), upsertQuoteFeed: vi.fn() };
});
vi.mock('./priceRounds.js');
vi.mock('./priceJobStore.js');

const chainId = 4663;
const quote = '0xquote00000000000000000000000000000f001';
const trade = { timestamp: 2000, quoteAmountRaw: 1_000_000_000_000_000_000n, quoteAssetDecimals: 18, blockNumber: 200n, logIndex: 1 };

describe('valueTradeUsd', () => {
  it('returns unavailable when there is no verified feed for the quote asset', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue(null);
    const result = await valueTradeUsd({} as never, chainId, quote, trade);
    expect(result).toEqual({ status: 'unavailable' });
  });

  it('returns pending when a verified feed exists but no round is backfilled at or before this trade yet, and backfill has not yet covered it', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue(null);
    vi.mocked(priceJobStore.hasCompletedRoundBackfillCovering).mockResolvedValue(false);
    expect(await valueTradeUsd({} as never, chainId, quote, trade)).toEqual({ status: 'pending' });
  });

  it('returns unavailable (not pending forever) when no round exists and a completed backfill already covered this trade\'s timestamp', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue(null);
    vi.mocked(priceJobStore.hasCompletedRoundBackfillCovering).mockResolvedValue(true);
    expect(await valueTradeUsd({} as never, chainId, quote, trade)).toEqual({ status: 'unavailable' });
  });

  it('returns pending (not a fabricated value) when the found round is older than the 24h freshness ceiling and backfill has not confirmed that is final', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue({ roundId: 1n, answerRaw: 100_000_000n, decimals: 8,
      startedAt: 0, updatedAt: 0, blockNumber: 1n, logIndex: 0 });
    vi.mocked(priceJobStore.hasCompletedRoundBackfillCovering).mockResolvedValue(false);
    const staleTrade = { ...trade, timestamp: 2000 + 25 * 3600 };
    expect(await valueTradeUsd({} as never, chainId, quote, staleTrade)).toEqual({ status: 'pending' });
  });

  it('returns unavailable (not pending forever) when the found round is stale and a completed backfill already confirmed nothing fresher exists', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue({ roundId: 1n, answerRaw: 100_000_000n, decimals: 8,
      startedAt: 0, updatedAt: 0, blockNumber: 1n, logIndex: 0 });
    vi.mocked(priceJobStore.hasCompletedRoundBackfillCovering).mockResolvedValue(true);
    const staleTrade = { ...trade, timestamp: 2000 + 25 * 3600 };
    expect(await valueTradeUsd({} as never, chainId, quote, staleTrade)).toEqual({ status: 'unavailable' });
  });

  it('prices the trade using the found round, never the latest/current price', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue({ roundId: 1n, answerRaw: 300_000_000_000n, decimals: 8,
      startedAt: 1999, updatedAt: 1999, blockNumber: 199n, logIndex: 0 });
    const result = await valueTradeUsd({} as never, chainId, quote, trade);
    expect(result).toEqual({ status: 'priced', usdValue: '3000' });
  });

  it('two trades with different historical prices value independently, never sharing one price', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
      feedAddress: '0xfeed' as never, aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified' });
    vi.mocked(priceRounds.findRoundAtOrBefore)
      .mockResolvedValueOnce({ roundId: 1n, answerRaw: 100_000_000_000n, decimals: 8, startedAt: 1000, updatedAt: 1000, blockNumber: 100n, logIndex: 0 })
      .mockResolvedValueOnce({ roundId: 2n, answerRaw: 500_000_000_000n, decimals: 8, startedAt: 3000, updatedAt: 3000, blockNumber: 300n, logIndex: 0 });
    const early = await valueTradeUsd({} as never, chainId, quote, { ...trade, timestamp: 1000, blockNumber: 100n });
    const later = await valueTradeUsd({} as never, chainId, quote, { ...trade, timestamp: 3000, blockNumber: 300n });
    expect(early).toEqual({ status: 'priced', usdValue: '1000' });
    expect(later).toEqual({ status: 'priced', usdValue: '5000' });
  });
  it('returns unavailable immediately for non-aggregator derived-pool and stock-reference feeds when no round exists', async () => {
    vi.mocked(priceJobStore.hasCompletedRoundBackfillCovering).mockReset();
    for (const source of ['derived-pool', 'stock-reference']) {
      vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({ chainId, quoteAssetAddress: quote as never,
        feedAddress: quote as never, aggregatorAddress: null, discoverySource: source, verificationStatus: 'verified' });
      vi.mocked(priceRounds.findRoundAtOrBefore).mockResolvedValue(null);
      expect(await valueTradeUsd({} as never, chainId, quote, trade)).toEqual({ status: 'unavailable' });
    }
    expect(priceJobStore.hasCompletedRoundBackfillCovering).not.toHaveBeenCalled();
  });
});

describe('valueTradesUsdBatch', () => {
  it('resolves each distinct feed once and batches round + backfill-coverage lookups', async () => {
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockReset();
    vi.mocked(priceRounds.findRoundsAtOrBeforeBatch).mockReset();
    vi.mocked(priceJobStore.findCompletedRoundBackfillCoverageBatch).mockReset();

    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValue({
      chainId, quoteAssetAddress: quote as never, feedAddress: '0xfeed' as never,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified',
    });
    vi.mocked(priceRounds.findRoundsAtOrBeforeBatch).mockResolvedValue([
      { roundId: 1n, answerRaw: 200_000_000_000n, decimals: 8, startedAt: 1000, updatedAt: 1000, blockNumber: 100n, logIndex: 0 },
      null,
    ]);
    vi.mocked(priceJobStore.findCompletedRoundBackfillCoverageBatch).mockResolvedValue([false]);

    const result = await valueTradesUsdBatch({} as never, [
      { chainId, quoteAssetAddress: quote, trade: { ...trade, timestamp: 1050, blockNumber: 101n } },
      { chainId, quoteAssetAddress: quote, trade: { ...trade, timestamp: 2000, blockNumber: 200n } },
      { chainId, quoteAssetAddress: quote, trade: { ...trade, quoteAssetDecimals: null } },
    ]);

    expect(feedRegistry.resolveVerifiedFeed).toHaveBeenCalledTimes(1);
    expect(priceRounds.findRoundsAtOrBeforeBatch).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      { status: 'priced', usdValue: '2000' },
      { status: 'pending' },
      { status: 'unavailable' },
    ]);
  });
});
