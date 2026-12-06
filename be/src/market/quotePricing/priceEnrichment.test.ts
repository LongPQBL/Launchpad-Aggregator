import { describe, expect, it, vi } from 'vitest';
import * as priceJobStore from './priceJobStore.js';
import * as feedDiscovery from './feedDiscovery.js';
import * as feedRegistry from './feedRegistry.js';
import * as roundBackfill from './roundBackfill.js';
import { enrichPricesOnce } from './priceEnrichment.js';

vi.mock('./priceJobStore.js');
vi.mock('./feedDiscovery.js');
vi.mock('./feedRegistry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./feedRegistry.js')>();
  return {
    ...actual,
    resolveVerifiedFeed: vi.fn(),
    resolveVerifiedFeedByFeedAddress: vi.fn().mockResolvedValue(null),
    upsertQuoteFeed: vi.fn(),
  };
});
vi.mock('./roundBackfill.js');

describe('enrichPricesOnce', () => {
  it('resolves a claimed feed-resolution job, persists the feed, and marks the job done', async () => {
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j1', jobType: 'feed_resolution', quoteAssetAddress: '0xquote', feedAddress: null, rangeStart: null, rangeEnd: null, attempts: 0, leaseId: 'l1' },
    ]);
    vi.mocked(feedDiscovery.discoverAndVerifyFeed).mockResolvedValue({ feedAddress: '0xfeed' as never, aggregatorAddress: '0xagg' as never });
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(feedRegistry.upsertQuoteFeed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ verificationStatus: 'verified', feedAddress: '0xfeed' }));
    expect(priceJobStore.finishPriceJob).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ok: true }, expect.anything());
    expect(report).toEqual({ claimed: 1, done: 1, pending: 0 });
  });

  it('enqueues an immediate round-backfill job covering the last 24h when a feed is newly verified, so a caller does not have to wait for the next rolling-window tick', async () => {
    const now = new Date('2026-10-05T00:00:00Z');
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j1', jobType: 'feed_resolution', quoteAssetAddress: '0xquote', feedAddress: null, rangeStart: null, rangeEnd: null, attempts: 0, leaseId: 'l1' },
    ]);
    vi.mocked(feedDiscovery.discoverAndVerifyFeed).mockResolvedValue({ feedAddress: '0xfeed' as never, aggregatorAddress: '0xagg' as never });
    await enrichPricesOnce({} as never, {} as never, 4663, now, vi.fn());
    const nowSeconds = Math.floor(now.getTime() / 1000);
    expect(priceJobStore.enqueueRoundBackfillJob).toHaveBeenCalledWith(expect.anything(), 4663, '0xfeed', nowSeconds - 86_400, nowSeconds);
  });

  it('marks a feed-resolution job rejected (not retried) when no trustworthy feed is found, without writing a fabricated quote_usd_feeds row', async () => {
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j2', jobType: 'feed_resolution', quoteAssetAddress: '0xquote2', feedAddress: null, rangeStart: null, rangeEnd: null, attempts: 0, leaseId: 'l2' },
    ]);
    vi.mocked(feedDiscovery.discoverAndVerifyFeed).mockResolvedValue(null);
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(feedRegistry.upsertQuoteFeed).not.toHaveBeenCalled();
    expect(priceJobStore.finishPriceJob).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ok: false, errorKind: 'rejected', error: expect.any(String) }, expect.anything());
    expect(report).toEqual({ claimed: 1, done: 0, pending: 1 });
  });

  it('runs a round-backfill job and marks it done', async () => {
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j3', jobType: 'round_backfill', quoteAssetAddress: null, feedAddress: '0xagg', rangeStart: 1000, rangeEnd: 2000, attempts: 0, leaseId: 'l3' },
    ]);
    vi.mocked(roundBackfill.backfillRoundsForFeed).mockResolvedValue(5);
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(roundBackfill.backfillRoundsForFeed).toHaveBeenCalledWith(expect.anything(), expect.anything(), 4663, '0xagg', 1000, 2000);
    expect(report.done).toBe(1);
  });

  it('a round-backfill job that throws (transport failure) retries, never permanently fails', async () => {
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j4', jobType: 'round_backfill', quoteAssetAddress: null, feedAddress: '0xagg2', rangeStart: 1000, rangeEnd: 2000, attempts: 0, leaseId: 'l4' },
    ]);
    vi.mocked(roundBackfill.backfillRoundsForFeed).mockRejectedValue(new Error('RPC timeout'));
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(priceJobStore.finishPriceJob).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ok: false, errorKind: 'transport', error: 'RPC timeout' }, expect.anything());
    expect(report.pending).toBe(1);
  });

  it('announces coverage.changed for the chain after a round backfill finishes, so pages with pending USD values look again', async () => {
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j5', jobType: 'round_backfill', quoteAssetAddress: null, feedAddress: '0xagg3', rangeStart: 1000, rangeEnd: 2000, attempts: 0, leaseId: 'l5' },
    ]);
    vi.mocked(roundBackfill.backfillRoundsForFeed).mockResolvedValue(3);
    vi.mocked(priceJobStore.finishPriceJob).mockResolvedValue(true);
    const query = vi.fn(async () => ({ rows: [] }));
    await enrichPricesOnce({ query } as never, {} as never, 4663, new Date(), vi.fn());
    expect(query).toHaveBeenCalledWith('SELECT pg_notify($1, $2)', ['launchpad_events', JSON.stringify({ type: 'coverage.changed', chainId: 4663 })]);
    query.mockClear();
    vi.mocked(priceJobStore.finishPriceJob).mockResolvedValue(false); // the lease was lost: someone else owns the result
    await enrichPricesOnce({ query } as never, {} as never, 4663, new Date(), vi.fn());
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects round-backfill jobs targeting non-aggregator derived-pool or stock-reference feeds', async () => {
    vi.mocked(roundBackfill.backfillRoundsForFeed).mockReset();
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j6', jobType: 'round_backfill', quoteAssetAddress: null, feedAddress: '0xderived', rangeStart: 1000, rangeEnd: 2000, attempts: 0, leaseId: 'l6' },
    ]);
    vi.mocked(feedRegistry.resolveVerifiedFeedByFeedAddress).mockResolvedValueOnce({
      chainId: 4663, quoteAssetAddress: '0xderived' as never, feedAddress: '0xderived' as never,
      aggregatorAddress: null, discoverySource: 'derived-pool', verificationStatus: 'verified',
    });
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(roundBackfill.backfillRoundsForFeed).not.toHaveBeenCalled();
    expect(priceJobStore.finishPriceJob).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      { ok: false, errorKind: 'rejected', error: 'feed has no on-chain aggregator' }, expect.anything());
    expect(report).toEqual({ claimed: 1, done: 0, pending: 1 });
  });

  it('closes a feed-resolution job as done immediately when the quote asset already has a verified feed', async () => {
    vi.mocked(feedDiscovery.discoverAndVerifyFeed).mockReset();
    vi.mocked(priceJobStore.finishPriceJob).mockReset();
    vi.mocked(priceJobStore.claimDuePriceJobs).mockResolvedValue([
      { id: 'j7', jobType: 'feed_resolution', quoteAssetAddress: '0xseeded', feedAddress: null, rangeStart: null, rangeEnd: null, attempts: 0, leaseId: 'l7' },
    ]);
    vi.mocked(feedRegistry.resolveVerifiedFeed).mockResolvedValueOnce({
      chainId: 4663, quoteAssetAddress: '0xseeded' as never, feedAddress: '0xfeed' as never,
      aggregatorAddress: '0xagg' as never, discoverySource: 'known-seed-2026-10-04', verificationStatus: 'verified',
    });
    const report = await enrichPricesOnce({} as never, {} as never, 4663, new Date(), vi.fn());
    expect(feedDiscovery.discoverAndVerifyFeed).not.toHaveBeenCalled();
    expect(priceJobStore.finishPriceJob).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ok: true }, expect.anything());
    expect(report).toEqual({ claimed: 1, done: 1, pending: 0 });
  });
});
