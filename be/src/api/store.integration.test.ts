import { afterAll, afterEach, beforeAll, describe, expect, it, vi, beforeEach } from 'vitest';
import { encodeAbiParameters, keccak256 } from 'viem';
import { createDatabase } from '../db/client.js';
import { upsertQuoteFeed } from '../market/quotePricing/feedRegistry.js';
import { upsertPriceRounds } from '../market/quotePricing/priceRounds.js';
import { refreshDueLaunchVolumes } from '../market/launchVolume/worker.js';
import { markVolumeBackfillComplete, recordVolumeWorkerHeartbeat } from '../market/launchVolume/state.js';
import { createApiStore } from './store.js';
import { ApiEventBus } from './events.js';
import { recomputeLaunchStats, refreshLaunchStatsOnce } from './launchStatsWorker.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://launchpad:launchpad_local@127.0.0.1:55432/launchpad_test';
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Integration tests require a database ending in _test');
const { pool } = createDatabase(databaseUrl);
const store = createApiStore(pool);

beforeEach(async () => {
  await pool.query('DELETE FROM launch_stats');
});
const source = 'envio-store-test';
const tokens = ['0x1313131313131313131313131313131313131313', '0x1414141414141414141414141414141414141414',
  '0x1515151515151515151515151515151515151515'];
const blockHash = '0x' + 'a'.repeat(64);
const txHash = '0x' + 'b'.repeat(64);
const blockNumber = 999999999n;
const rawLogId = `4663:${blockHash}:${txHash}:4`;
// Real zero-address convention for native ETH (Pons' quote-asset convention) — matches
// usdPricing.ts's FEEDS map, which is keyed by address, not symbol (final-review Critical 1).
const ETH_ADDRESS = '0x0000000000000000000000000000000000000000';
// Computed at test-run time, not hardcoded, so this never drifts into readUsdPrice's 24h staleness
// rejection as real wall-clock time passes — same fix applied to usdPricing.test.ts this session.
const FRESH_FEED_UPDATED_AT = BigInt(Math.floor(Date.now() / 1000) - 60);

beforeAll(async () => {
  await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
    VALUES ($1,4663,'v1',$2,0,0,0,'backfilling') ON CONFLICT DO NOTHING`, [source, tokens[0]]);
  await pool.query(`INSERT INTO raw_logs (id,chain_id,source_id,block_number,block_hash,tx_hash,log_index,address,topics,data)
    VALUES ($1,4663,$2,$3,$4,$5,4,$6,'[]','0x') ON CONFLICT DO NOTHING`,
  [rawLogId, source, blockNumber.toString(), blockHash, txHash, tokens[0]]);
  for (const [i, logIndex] of [5, 4, 2].entries()) {
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,$3,$4,'T',18,'pons','v1',$1,$1,$5,$6,$7,$1,'ETH',18,'trading') ON CONFLICT DO NOTHING`,
    [tokens[i], source, i === 1 ? rawLogId : null, `Token${i}`, blockNumber.toString(), txHash, logIndex]);
  }
});
afterAll(async () => {
  await pool.query('DELETE FROM launches WHERE token_address = ANY($1)', [tokens]);
  await pool.query('DELETE FROM raw_logs WHERE id = $1', [rawLogId]);
  await pool.query('DELETE FROM sources WHERE id = $1', [source]);
  await pool.end();
});

describe('listLaunches without raw log provenance', () => {
  it('sorts all matching launches by cached TVL in either direction, with pagination and nulls last', async () => {
    try {
      for (const [index, token] of tokens.entries()) {
        await pool.query('UPDATE launches SET name = $1 WHERE token_address = $2', [`MetricSort ${index}`, token]);
      }
      for (const [token, tvl] of [[tokens[0], '100'], [tokens[1], '300']] as const) {
        await pool.query(`INSERT INTO launch_stats (chain_id, token_address, stats, computed_at)
          VALUES (4663, $1, $2, now()) ON CONFLICT (chain_id, token_address)
          DO UPDATE SET stats = EXCLUDED.stats, computed_at = EXCLUDED.computed_at`, [token, JSON.stringify({ tvlUsd: tvl })]);
      }

      const first = await store.listLaunches({ limit: 1, search: 'MetricSort', sort: 'tvlUsd', direction: 'asc' });
      const second = await store.listLaunches({ limit: 1, search: 'MetricSort', sort: 'tvlUsd', direction: 'asc', cursor: first.nextCursor! });
      const third = await store.listLaunches({ limit: 1, search: 'MetricSort', sort: 'tvlUsd', direction: 'asc', cursor: second.nextCursor! });
      expect([first.items[0].tokenAddress, second.items[0].tokenAddress, third.items[0].tokenAddress]).toEqual([tokens[0], tokens[1], tokens[2]]);
      expect(third.nextCursor).toBeNull();

      const descending = await store.listLaunches({ limit: 3, search: 'MetricSort', sort: 'tvlUsd', direction: 'desc' });
      expect(descending.items.map((item) => item.tokenAddress)).toEqual([tokens[1], tokens[0], tokens[2]]);
    } finally {
      for (const [index, token] of tokens.entries()) {
        await pool.query('UPDATE launches SET name = $1 WHERE token_address = $2', [`Token${index}`, token]);
      }
    }
  });

  it('keeps a launch without a name and symbol out of every list until its metadata arrives', async () => {
    try {
      await pool.query('UPDATE launches SET name = NULL, symbol = NULL WHERE token_address = $1', [tokens[0]]);
      const lists = [
        await store.listLaunches({ limit: 200 }),
        await store.listLaunches({ limit: 200, sort: 'fdvUsd', direction: 'desc' }),
      ];
      for (const list of lists) {
        const listed = list.items.map((item) => item.tokenAddress);
        expect(listed).not.toContain(tokens[0]);
        expect(listed).toContain(tokens[1]);
      }
    } finally {
      await pool.query(`UPDATE launches SET name = 'Token0', symbol = 'T' WHERE token_address = $1`, [tokens[0]]);
    }
  });

  it('includes null-source rows and preserves block/tx/log pagination across old and new rows', async () => {
    const first = await store.listLaunches({ limit: 1, chainId: 4663 });
    expect(first.items[0].tokenAddress).toBe(tokens[0]);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.listLaunches({ limit: 1, chainId: 4663, cursor: first.nextCursor! });
    expect(second.items[0].tokenAddress).toBe(tokens[1]);
    const third = await store.listLaunches({ limit: 1, chainId: 4663, cursor: second.nextCursor! });
    expect(third.items[0].tokenAddress).toBe(tokens[2]);
  });

  it('filters by platform — a real (if currently one-option) filter per the spec\'s confirmed decision', async () => {
    await pool.query('UPDATE launches SET platform = $1 WHERE token_address = $2', ['other-launchpad', tokens[1]]);
    try {
      const ponsOnly = await store.listLaunches({ limit: 10, chainId: 4663, platform: 'pons' });
      expect(ponsOnly.items.map((item) => item.tokenAddress)).not.toContain(tokens[1]);
      expect(ponsOnly.items.map((item) => item.tokenAddress)).toContain(tokens[0]);

      const otherOnly = await store.listLaunches({ limit: 10, chainId: 4663, platform: 'other-launchpad' });
      expect(otherOnly.items.map((item) => item.tokenAddress)).toEqual([tokens[1]]);

      const combined = await store.listLaunches({ limit: 10, chainId: [4663, 1], platform: ['pons', 'other-launchpad'] });
      expect(combined.items.map((item) => item.tokenAddress)).toEqual(expect.arrayContaining([tokens[0], tokens[1]]));
    } finally {
      await pool.query('UPDATE launches SET platform = $1 WHERE token_address = $2', ['pons', tokens[1]]);
    }
  });
});

describe('a near-realtime-synced launch with unresolved core metadata', () => {
  const pendingToken = '0x1818181818181818181818181818181818181818';
  const pendingSource = 'envio-store-pending-metadata-test';

  beforeAll(async () => {
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v1',$2,0,0,0,'backfilling') ON CONFLICT DO NOTHING`, [pendingSource, pendingToken]);
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status,core_metadata_read_state)
      VALUES (4663,$1,$2,NULL,NULL,NULL,NULL,'pons','v1',$1,$1,1,$3,9,$1,NULL,NULL,'trading','pending') ON CONFLICT DO NOTHING`,
    [pendingToken, pendingSource, `0x${'9'.repeat(64)}`]);
  });
  afterAll(async () => {
    await pool.query('DELETE FROM launches WHERE token_address = $1', [pendingToken]);
    await pool.query('DELETE FROM sources WHERE id = $1', [pendingSource]);
  });

  it('serves name/symbol/quoteAsset as null and degrades FDV/TVL to null instead of crashing', async () => {
    const detail = await store.getLaunch(4663, pendingToken);
    expect(detail).not.toBeNull();
    expect(detail!.name).toBeNull();
    expect(detail!.symbol).toBeNull();
    expect(detail!.quoteAsset.symbol).toBeNull();
    expect(detail!.quoteAsset.decimals).toBeNull();
    expect(detail!.fdvUsd).toBeNull();
    expect(detail!.tvlUsd).toBeNull();

    const list = await store.listLaunches({ limit: 50, chainId: 4663 });
    // A launch whose name and symbol are not resolved yet is not listed (the detail page above still serves it).
    expect(list.items.find((row) => row.tokenAddress === pendingToken)).toBeUndefined();
  });
});

describe('safe head considers envio_chain_progress (final review, Important 3)', () => {
  const headToken = '0x1616161616161616161616161616161616161616';
  const headSource = 'envio-store-head-test';
  const headBlock = 99_999_999_999n;

  afterAll(async () => {
    await pool.query('DELETE FROM fast_lane_venue_coverage WHERE chain_id = 4663 AND venue_id = $1', [`4663:v3_pool:${headToken}`]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [headToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [headToken]);
    await pool.query('DELETE FROM sources WHERE id = ANY($1)', [[headSource, `${headSource}-trades`]]);
    await pool.query('DELETE FROM envio_chain_progress WHERE chain_id = 4663');
  });

  it('reports a launch as complete once envio_chain_progress reflects a head its source has reached, with no observed_blocks rows at all', async () => {
    // launchpad_test has no observed_blocks rows for chain 4663 (confirmed separately) — so with
    // envio_chain_progress also empty, safeHead must be null and coverage incomplete. Once
    // envio_chain_progress is set, safeHead must reflect it (GREATEST(NULL, headBlock) = headBlock).
    for (const id of [headSource, `${headSource}-trades`]) {
      await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
        VALUES ($1,4663,'v1',$2,0,0,$3,'caught_up') ON CONFLICT (id) DO UPDATE SET confirmed_to_block = $3, status = 'caught_up'`,
      [id, headToken, headBlock.toString()]);
    }
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'HeadTest','HT',18,'pons','v1',$1,$1,1,$3,0,$1,'ETH',18,'trading') ON CONFLICT DO NOTHING`,
    [headToken, headSource, '0x' + 'e'.repeat(64)]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v3_pool',$2,$3,NULL,1,true) ON CONFLICT (id) DO UPDATE SET source_id = EXCLUDED.source_id, official = true`,
    [`4663:v3_pool:${headToken}`, headToken, headSource]);

    const beforeHead = await store.getLaunch(4663, headToken);
    expect(beforeHead?.coverageStatus).toBe('backfilling');

    await pool.query(`INSERT INTO envio_chain_progress (chain_id, head_block) VALUES (4663, $1)
      ON CONFLICT (chain_id) DO UPDATE SET head_block = $1`, [headBlock.toString()]);

    const afterHead = await store.getLaunch(4663, headToken);
    expect(afterHead?.coverageStatus).toBe('caught_up');

    // The lane can replace only this venue's trade watermark. Factory coverage remains Envio-owned.
    await pool.query('UPDATE sources SET confirmed_to_block = 900 WHERE id = $1', [`${headSource}-trades`]);
    await pool.query(`INSERT INTO fast_lane_state (chain_id,last_block,coverage_block) VALUES (4663,$1,$1)
      ON CONFLICT (chain_id) DO UPDATE SET last_block=$1, coverage_block=$1`, [headBlock.toString()]);
    await pool.query(`INSERT INTO fast_lane_venue_coverage (chain_id,venue_id,envio_bridge_block) VALUES (4663,$1,800)
      ON CONFLICT (chain_id,venue_id) DO UPDATE SET envio_bridge_block=800`, [`4663:v3_pool:${headToken}`]);
    const laneCovered = await store.getLaunch(4663, headToken);
    expect(laneCovered?.coverageStatus).toBe('caught_up');

    await pool.query('UPDATE sources SET confirmed_to_block = 99999999998 WHERE id = $1', [headSource]);
    const factoryBehind = await store.getLaunch(4663, headToken);
    expect(factoryBehind?.coverageStatus).toBe('backfilling');
    await pool.query('DELETE FROM fast_lane_venue_coverage WHERE chain_id = 4663 AND venue_id = $1', [`4663:v3_pool:${headToken}`]);
    await pool.query('DELETE FROM fast_lane_state WHERE chain_id = 4663');
    await pool.query('UPDATE sources SET confirmed_to_block = $1 WHERE id = $2', [headBlock.toString(), `${headSource}-trades`]);
  });
});

describe('getCoverage: incremental sync observability', () => {
  afterAll(async () => {
    await pool.query('DELETE FROM envio_sync_cursors WHERE chain_id = 4663');
    await pool.query('DELETE FROM unresolved_events WHERE chain_id = 4663');
    await pool.query('DELETE FROM envio_chain_progress WHERE chain_id = 4663');
  });

  it('stays incomplete (null confirmed block) while any required stream has never been synced, even with an observed Envio head', async () => {
    await pool.query('DELETE FROM envio_sync_cursors WHERE chain_id = 4663');
    await pool.query(`INSERT INTO envio_chain_progress (chain_id, head_block) VALUES (4663, 1000)
      ON CONFLICT (chain_id) DO UPDATE SET head_block = 1000`);

    const coverage = await store.getCoverage();
    expect(coverage.incrementalSync?.observedEnvioHead).toBe('1000');
    expect(coverage.incrementalSync?.tailConfirmedBlock).toBeNull();
    expect(coverage.incrementalSync?.tailLagBlocks).toBeNull();
  });

  it('reports tail lag, history backlog, and unresolved/repair counters once every stream has a cursor', async () => {
    await pool.query('DELETE FROM envio_sync_cursors WHERE chain_id = 4663');
    await pool.query('DELETE FROM unresolved_events WHERE chain_id = 4663');
    const streams = ['v1-launch', 'v1-swap', 'v2-launch', 'v2-curve', 'v2-buyback', 'v2-lifecycle', 'v4-initialize', 'v4-swap'];
    for (const stream of streams) {
      await pool.query(`INSERT INTO envio_sync_cursors (chain_id, stream, lane, block_number, log_index, raw_id, processed_watermark)
        VALUES (4663, $1, 'tail', 900, -1, '', 900), (4663, $1, 'history', 300, -1, '', 300)`, [stream]);
    }
    await pool.query(`INSERT INTO unresolved_events (chain_id, stream, raw_id, reason, block_number) VALUES (4663, 'v1-swap', 'cov-test-1', 'dependency_missing', 850)`);
    await pool.query(`INSERT INTO envio_chain_progress (chain_id, head_block) VALUES (4663, 1000)
      ON CONFLICT (chain_id) DO UPDATE SET head_block = 1000`);

    const coverage = await store.getCoverage();
    expect(coverage.incrementalSync?.observedEnvioHead).toBe('1000');
    // v1-swap's unresolved event at 850 caps its own tail confirmation at 849, which becomes the
    // cross-stream minimum even though every other stream reached 900.
    expect(coverage.incrementalSync?.tailConfirmedBlock).toBe('849');
    expect(coverage.incrementalSync?.tailLagBlocks).toBe('151');
    expect(coverage.incrementalSync?.historyConfirmedBlock).toBe('300');
    expect(coverage.incrementalSync?.historyBacklogBlocks).toBe('700');
    expect(coverage.incrementalSync?.unresolvedEventCount).toBe(1);
  });
});

describe('trade USD value (Important: must be null for an unknown quote asset, never 0)', () => {
  const usdToken = '0x1717171717171717171717171717171717171717';
  const usdSource = 'envio-store-usd-test';
  const venueId = `4663:curve:${usdToken}`;
  const txHash2 = '0x' + 'c'.repeat(64);
  const historicalFeed: `0x${string}` = `0x${'f'.repeat(40)}`;

  async function seed(quoteAssetAddress: string, quoteAssetSymbol: string): Promise<void> {
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v2',$2,0,0,0,'backfilling') ON CONFLICT DO NOTHING`, [usdSource, usdToken]);
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'UsdTest','UT',18,'pons','v2',$1,$1,1,$3,0,$5,$4,18,'trading') ON CONFLICT DO NOTHING`,
    [usdToken, usdSource, txHash2, quoteAssetSymbol, quoteAssetAddress]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'curve',$2,$3,NULL,1,true) ON CONFLICT (id) DO NOTHING`,
    [venueId, usdToken, usdSource]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1,$3,$4,0,1700000000,'buy','1000000000000000000','1000000000000000000',$1,'CurveBuy','user_trade',$1)
      ON CONFLICT DO NOTHING`,
    [usdToken, venueId, blockHash, txHash2]);
  }

  afterAll(async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM sources WHERE id = $1', [usdSource]);
    await pool.query('DELETE FROM price_jobs WHERE chain_id = 4663 AND feed_address = $1', [historicalFeed]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = 4663 AND feed_address = $1', [historicalFeed]);
    await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = 4663 AND quote_asset_address = $1', [ETH_ADDRESS]);
  });

  it('returns null usdValue and usdValueApprox=false for a trade whose quote asset has no Chainlink feed', async () => {
    await seed(usdToken, 'SPCX'); // no real feed matches this placeholder address — exercises the no-feed path
    const readContract = vi.fn();
    const storeWithRpc = createApiStore(pool);
    const trades = await storeWithRpc.listTrades(4663, usdToken, { limit: 10 });
    expect(trades.items[0]!.usdValue).toBeNull();
    expect(trades.items[0]!.usdValueApprox).toBe(false);
    expect(trades.items[0]!.usdValueStatus).toBe('unavailable');
    expect(readContract).not.toHaveBeenCalled();
  });

  it('values a trade at its own historical quote price, never the current/latest price, and never changes when the latest price moves', async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = 4663 AND feed_address = $1', [historicalFeed]);
    await seed(ETH_ADDRESS, 'ETH'); // real zero-address convention for native ETH; trade sits at (block_number=1, log_index=0), timestamp=1700000000
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: ETH_ADDRESS as `0x${string}`, feedAddress: historicalFeed,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
    await upsertPriceRounds(pool, 4663, historicalFeed, [
      // A decoy round at an EARLIER chain position with a wildly different price — proves position,
      // not recency of insertion or "the latest round", drives selection.
      { roundId: 1n, answerRaw: 999999999999n, decimals: 8, startedAt: 1_600_000_000, updatedAt: 1_600_000_000, blockNumber: 0n, logIndex: 0 },
      // The round at-or-before the trade's own (blockNumber, logIndex) — this is the one that must win.
      { roundId: 2n, answerRaw: 269170223591n, decimals: 8, startedAt: 1_699_999_000, updatedAt: 1_699_999_000, blockNumber: 1n, logIndex: 0 },
    ]);

    const trades = await store.listTrades(4663, usdToken, { limit: 10 });
    expect(trades.items[0]!.usdValueStatus).toBe('priced');
    expect(Number(trades.items[0]!.usdValue)).toBeCloseTo(2691.70223591, 2);
    expect(trades.items[0]!.usdValueApprox).toBe(true);
  });

  it('returns usdValueStatus: pending (not a silently-approximated value) and enqueues a round-backfill job when the historical round is missing', async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = 4663 AND feed_address = $1', [historicalFeed]);
    await pool.query(`DELETE FROM price_jobs WHERE chain_id = 4663 AND job_type = 'round_backfill' AND feed_address = $1`, [historicalFeed]);
    await seed(ETH_ADDRESS, 'ETH');
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: ETH_ADDRESS as `0x${string}`, feedAddress: historicalFeed,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
    // No rounds at all — the feed is verified but has no backfilled history yet.

    const trades = await store.listTrades(4663, usdToken, { limit: 10 });
    expect(trades.items[0]!.usdValue).toBeNull();
    expect(trades.items[0]!.usdValueStatus).toBe('pending');

    const jobs = await pool.query(`SELECT range_start, range_end FROM price_jobs
      WHERE chain_id = 4663 AND job_type = 'round_backfill' AND feed_address = $1`, [historicalFeed]);
    expect(jobs.rows.length).toBeGreaterThan(0);
    expect(jobs.rows.some((row) => Number(row.range_start) <= 1_700_000_000 && Number(row.range_end) >= 1_700_000_000)).toBe(true);
  });

  it('coalesces every pending row on one page into a single round-backfill job per feed, not one job per row', async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = 4663 AND feed_address = $1', [historicalFeed]);
    await pool.query(`DELETE FROM price_jobs WHERE chain_id = 4663 AND job_type = 'round_backfill' AND feed_address = $1`, [historicalFeed]);
    await seed(ETH_ADDRESS, 'ETH'); // seeds one trade at timestamp 1,700,000,000
    // A second trade, far enough from the first that one ±3600s job per row would need two jobs —
    // coalescing into [min-3600, max+3600] must still produce exactly one.
    const farApartTimestamp = 1_700_100_000;
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,2,$3,$4,0,$5,'buy','1','1',$1,'CurveBuy','user_trade',$1) ON CONFLICT DO NOTHING`,
    [usdToken, venueId, blockHash, '0x' + 'c2'.repeat(32), farApartTimestamp]);
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: ETH_ADDRESS as `0x${string}`, feedAddress: historicalFeed,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });

    const trades = await store.listTrades(4663, usdToken, { limit: 10 });
    expect(trades.items.every((item) => item.usdValueStatus === 'pending')).toBe(true);

    const jobs = await pool.query(`SELECT range_start, range_end FROM price_jobs
      WHERE chain_id = 4663 AND job_type = 'round_backfill' AND feed_address = $1`, [historicalFeed]);
    expect(jobs.rows).toHaveLength(1);
    expect(Number(jobs.rows[0].range_start)).toBeLessThanOrEqual(1_700_000_000 - 3600);
    expect(Number(jobs.rows[0].range_end)).toBeGreaterThanOrEqual(farApartTimestamp + 3600);
  });

  it('returns usdValueStatus: unavailable when there is no verified feed for the quote asset at all, and enqueues no round-backfill job', async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [usdToken]);
    await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = 4663 AND quote_asset_address = $1', [usdToken]);
    const before = await pool.query(`SELECT count(*)::int AS count FROM price_jobs WHERE job_type = 'round_backfill'`);
    await seed(usdToken, 'SPCX'); // same placeholder-address convention as the no-feed test above — a feed_resolution
    // job may already exist for this address from the Task 6 sync-path hook; that's fine and expected.

    const trades = await store.listTrades(4663, usdToken, { limit: 10 });
    expect(trades.items[0]!.usdValue).toBeNull();
    expect(trades.items[0]!.usdValueStatus).toBe('unavailable');

    const after = await pool.query(`SELECT count(*)::int AS count FROM price_jobs WHERE job_type = 'round_backfill'`);
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });
});

describe('new stats fields degrade per-launch, not per-page (Review Focus)', () => {
  const goodToken = '0x1818181818181818181818181818181818181818';
  const brokenToken = '0x1919191919191919191919191919191919191919';
  const statsSource = 'envio-store-stats-test';
  const goodVenueId = `4663:v3_pool:${goodToken}`;
  const noFeedToken = '0x1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a';
  const noFeedQuote = '0x' + 'ab'.repeat(20);
  const statsEthFeed = '0x78f3556b67e17df817d51ef5a990cdaf09e8d3a9';

  beforeAll(async () => {
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v1',$2,0,0,2000,'caught_up') ON CONFLICT DO NOTHING`, [statsSource, goodToken]);
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v1',$2,0,0,2000,'caught_up') ON CONFLICT DO NOTHING`, [`${statsSource}-trades`, goodToken]);
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ('pons-v2-lifecycle',4663,'v2',$1,0,2000,2000,'caught_up') ON CONFLICT (id) DO UPDATE SET
        scanned_to_block = GREATEST(sources.scanned_to_block, EXCLUDED.scanned_to_block),
        confirmed_to_block = GREATEST(sources.confirmed_to_block, EXCLUDED.confirmed_to_block), status = 'caught_up'`, [goodToken]);
    await pool.query(`INSERT INTO envio_chain_progress (chain_id, head_block) VALUES (4663, 2000)
      ON CONFLICT (chain_id) DO UPDATE SET head_block = 2000`);
    for (const [i, token] of [goodToken, brokenToken].entries()) {
      await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
        platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
        quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
        VALUES (4663,$1,$2,NULL,$3,'ST',18,'pons','v1',$1,$1,$4,$5,0,$6,'ETH',18,'trading') ON CONFLICT DO NOTHING`,
      [token, statsSource, `Stats${i}`, (1000 + i).toString(), '0x' + String(i).repeat(64), ETH_ADDRESS]);
    }
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'NoFeed','NF',18,'pons','v1',$1,$1,1002,$3,0,$4,'XYZ',18,'trading') ON CONFLICT DO NOTHING`,
    [noFeedToken, statsSource, '0x' + '2'.repeat(64), noFeedQuote]);
    // The "good" launch needs a real priced trade so this test can prove it gets a genuine
    // non-null fdvUsd, not just that the broken sibling is null (final-review Important 8).
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v3_pool',$2,$3,NULL,1,true) ON CONFLICT (id) DO NOTHING`,
    [goodVenueId, goodToken, `${statsSource}-trades`]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1,$3,$4,0,$6,'buy','1000000000000000000','1000000000000000000',$5,'1','1','V3Swap','user_trade',$1)
      ON CONFLICT DO NOTHING`,
    [goodToken, goodVenueId, blockHash, '0x' + 'd'.repeat(64), ETH_ADDRESS, Math.floor(Date.now() / 1000) - 100]);
    // Self-contained, not reliant on another test file's quote_usd_feeds seed — readUsdPrice
    // resolves through the persisted registry now, not a hardcoded map.
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: ETH_ADDRESS as `0x${string}`, feedAddress: statsEthFeed,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
  });
  afterAll(async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [goodToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [goodToken]);
    await pool.query('DELETE FROM launches WHERE token_address = ANY($1)', [[goodToken, brokenToken, noFeedToken]]);
    await pool.query('DELETE FROM sources WHERE id = ANY($1)', [[statsSource, `${statsSource}-trades`]]);
    await pool.query('DELETE FROM envio_chain_progress WHERE chain_id = 4663');
    await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = 4663 AND quote_asset_address = $1', [ETH_ADDRESS]);
    await pool.query("UPDATE sources SET scanned_to_block = 0, confirmed_to_block = 0, status = 'backfilling' WHERE id = 'pons-v2-lifecycle'");
  });

  function rpcClient() {
    return vi.fn(async ({ address, functionName }: { address: string; functionName: string }) => {
      if (functionName === 'decimals') return 8;
      if (functionName === 'latestRoundData') return [1n, 269170223591n, FRESH_FEED_UPDATED_AT, FRESH_FEED_UPDATED_AT, 1n];
      if (functionName === 'totalSupply') {
        if (address.toLowerCase() === brokenToken.toLowerCase()) throw new Error('execution reverted');
        return 1_000_000n * 10n ** 18n;
      }
      if (functionName === 'balanceOf') return 0n;
      throw new Error(`unexpected ${functionName}`);
    });
  }

  it('returns null stats for a launch whose totalSupply() reverts, while a sibling launch keeps its real name/symbol and gets a real fdvUsd', async () => {
    const readContract = rpcClient();
    await pool.query('DELETE FROM launch_stats');
    await refreshLaunchStatsOnce(pool, { readContract } as never, 100000, new Date());
    const storeWithRpc = createApiStore(pool);
    const page = await storeWithRpc.listLaunches({ limit: 50, chainId: 4663 });
    const good = page.items.find((item) => item.tokenAddress === goodToken);
    const broken = page.items.find((item) => item.tokenAddress === brokenToken);
    expect(good).toBeDefined();
    expect(broken).toBeDefined();
    expect(broken!.fdvUsd).toBeNull();
    expect(broken!.marketCapUsd).toBeNull();
    expect(good!.name).toBe('Stats0');
    expect(broken!.name).toBe('Stats1');
    expect(good!.fdvUsd).not.toBeNull();
    expect(Number(good!.fdvUsd)).toBeCloseTo(1_000_000 * 2691.70223591, 0);
    expect(good!.marketCapUsd).toBe(good!.fdvUsd);
    expect(good!.week52High).toBe('1');
    expect(good!.week52Low).toBe('1');
  });

  it('getLaunch returns the quote asset USD price when an rpcClient is configured', async () => {
    const storeWithRpc = createApiStore(pool, { readContract: rpcClient() } as never);
    const detail = await storeWithRpc.getLaunch(4663, goodToken);
    expect(detail).not.toBeNull();
    expect(detail!.quotePriceUsd).not.toBeNull();
    expect(Number(detail!.quotePriceUsd)).toBeCloseTo(2691.70223591, 5);
  });

  it('getLaunch returns quotePriceUsd null (not 0) when no rpcClient is configured', async () => {
    const detail = await createApiStore(pool).getLaunch(4663, goodToken);
    expect(detail!.quotePriceUsd).toBeNull();
    expect(detail!.name).toBe('Stats0');
  });

  it('getLaunch still loads, with quotePriceUsd null, when the quote asset has no verified feed', async () => {
    const detail = await createApiStore(pool, { readContract: rpcClient() } as never).getLaunch(4663, noFeedToken);
    expect(detail).not.toBeNull();
    expect(detail!.quotePriceUsd).toBeNull();
  });

  it('getLaunch also returns real stats for a single launch (final-review Important 8)', async () => {
    const readContract = rpcClient();
    await pool.query('DELETE FROM launch_stats');
    await refreshLaunchStatsOnce(pool, { readContract } as never, 100000, new Date());
    const storeWithRpc = createApiStore(pool);
    const detail = await storeWithRpc.getLaunch(4663, goodToken);
    expect(detail).not.toBeNull();
    expect(detail!.fdvUsd).not.toBeNull();
    expect(Number(detail!.fdvUsd)).toBeCloseTo(1_000_000 * 2691.70223591, 0);
    expect(detail!.marketCapUsd).toBe(detail!.fdvUsd);
    expect(detail!.week52High).toBe('1');
    expect(detail!.week52Low).toBe('1');
    expect(detail!.priceUsd).not.toBeNull();
    expect(Number(detail!.priceUsd)).toBeCloseTo(2691.70223591, 5);
    expect(detail!.tokenDecimals).toBe(18);
  });

  it('recomputeLaunchStats stores the figures of one launch at once, and reports an unknown launch', async () => {
    await pool.query('DELETE FROM launch_stats');
    const client = { readContract: rpcClient() } as never;
    expect(await recomputeLaunchStats(pool, client, 4663, goodToken.toUpperCase().replace('0X', '0x'))).toBe(true);
    const stored = await pool.query('SELECT token_address FROM launch_stats');
    expect(stored.rows.map((row) => row.token_address)).toEqual([goodToken]);
    expect(await recomputeLaunchStats(pool, client, 4663, '0x9999999999999999999999999999999999999999')).toBe(false);
  });

  it('computes 52-week high/low and 1h/1d change from one formatting pass (no duplicate formatRational work)', async () => {
    // Regression guard for the dedup refactor (be/src/api/store.ts's computeStats): two extra
    // trades at distinct prices and ages give week52High/Low and change1h/change1d each a distinct,
    // independently-verifiable expected value computed from the SAME three trades — a formatting
    // bug that duplicated or dropped a row would show up as a wrong number here, not just a defined one.
    const nowSeconds = Math.floor(Date.now() / 1000);
    const pastHourTxHash = '0x' + 'e1'.repeat(32);
    const pastDayTxHash = '0x' + 'e2'.repeat(32);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,2,$3,$4,0,$6,'buy','1000000000000000000','2000000000000000000',$5,'2','1','V3Swap','user_trade',$1)
      ON CONFLICT DO NOTHING`,
    [goodToken, goodVenueId, blockHash, pastHourTxHash, ETH_ADDRESS, nowSeconds - 7_200]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,3,$3,$4,0,$6,'buy','1000000000000000000','4000000000000000000',$5,'4','1','V3Swap','user_trade',$1)
      ON CONFLICT DO NOTHING`,
    [goodToken, goodVenueId, blockHash, pastDayTxHash, ETH_ADDRESS, nowSeconds - 90_000]);
    try {
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, { readContract: rpcClient() } as never, 100000, new Date());
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      // Three priced trades for goodToken: price 1 (~100s ago, from beforeAll), price 2 (2h ago),
      // price 4 (25h ago) — so high=4, low=1.
      expect(detail?.week52High).toBe('4');
      expect(detail?.week52Low).toBe('1');
      // change1h: latest price at/before now is 1 (the ~100s-ago trade); latest at/before now-3600 is
      // 2 (the 2h-ago trade, the only one old enough) -> (1-2)/2*100 = -50.
      expect(detail?.change1h).toBe('-50');
      // change1d: latest at/before now-86400 is 4 (the 25h-ago trade, the only one old enough) ->
      // (1-4)/4*100 = -75.
      expect(detail?.change1d).toBe('-75');
    } finally {
      await pool.query('DELETE FROM trades WHERE tx_hash = ANY($1)', [[pastHourTxHash, pastDayTxHash]]);
    }
  });

  it('retains the last published stats while the launch trade source is backfilling', async () => {
    await pool.query(`INSERT INTO launch_stats (chain_id,token_address,stats,computed_at) VALUES (4663,$1,$2::jsonb,now())
      ON CONFLICT (chain_id,token_address) DO UPDATE SET stats=EXCLUDED.stats,computed_at=EXCLUDED.computed_at`,
    [goodToken, JSON.stringify({ fdvUsd: '123', marketCapUsd: '123', priceUsd: '1', week52High: '4', week52Low: '1',
      week52HighUsd: '4', week52LowUsd: '1', change1h: '2', change1d: '3', tvlUsd: null, tvlBasis: null,
      tvlBlockNumber: null, tvlPriceSource: null, tvlPriceUpdatedAt: null, tvlUnavailableReason: 'unavailable' })]);
    await pool.query('UPDATE sources SET status = $1, confirmed_to_block = 0 WHERE id = $2', ['backfilling', `${statsSource}-trades`]);
    try {
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      expect(detail?.statsComputedAt).not.toBeNull();
      expect(detail?.fdvUsd).toBe('123');
      expect(detail?.week52High).toBe('4');
      expect(detail?.week52Low).toBe('1');
    } finally {
      await pool.query('UPDATE sources SET status = $1, confirmed_to_block = 2000 WHERE id = $2', ['caught_up', `${statsSource}-trades`]);
    }
  });

  it('withholds USD valuations for an unknown quote address even if its symbol says ETH', async () => {
    await pool.query('UPDATE launches SET quote_asset_address = $1 WHERE token_address = $2', [goodToken, goodToken]);
    try {
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      expect(detail?.coverageStatus).toBe('caught_up');
      expect(detail?.fdvUsd).toBeNull();
      expect(detail?.marketCapUsd).toBeNull();
    } finally {
      await pool.query('UPDATE launches SET quote_asset_address = $1 WHERE token_address = $2', [ETH_ADDRESS, goodToken]);
    }
  });

  it('has no TVL for a token on its bonding curve and spends no read on it, while its other figures still compute', async () => {
    const usdg = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
    const usdgFeed = '0x61b7e5650328764b076a108eff5fa7282a1b9ad2';
    const curve = '0xf17871c268122408f677073066bb36fecddc1ba0';
    await pool.query(`UPDATE launches SET protocol_version='v2', quote_asset_address=$1,
      quote_asset_symbol='USDG', quote_asset_decimals=6 WHERE token_address=$2`, [usdg, goodToken]);
    await pool.query("UPDATE venues SET kind='curve',ref=$1 WHERE id=$2", [curve, goodVenueId]);
    await pool.query("UPDATE sources SET status='backfilling',confirmed_to_block=0 WHERE id=$1", [statsSource]);
    // This test is self-contained, not reliant on any other test file's quote_usd_feeds seed —
    // readUsdPrice resolves through the persisted registry now, not a hardcoded map.
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: usdg as `0x${string}`, feedAddress: usdgFeed as `0x${string}`,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
    try {
      const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
        if (functionName === 'decimals') return 8;
        if (functionName === 'latestRoundData') {
          const now = BigInt(Math.floor(Date.now() / 1000));
          return [1n, 100_000_000n, now, now, 1n];
        }
        if (functionName === 'getLaunchedToken') return { exists: true, phase: 0, token: goodToken, curve };
        if (functionName === 'realQuoteReserve') return 15_700_717n;
        if (functionName === 'totalSupply') return 1_000_000n * 10n ** 18n;
        if (functionName === 'balanceOf') return 0n;
        throw new Error(functionName);
      });
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, { readContract, getBlockNumber: async () => 77_455_470n } as never, 100000, new Date());
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      expect(detail?.coverageStatus).toBe('backfilling');
      expect(detail?.tvlUsd).toBeNull();
      expect(detail?.tvlUnavailableReason).toBe('unavailable');
      // No factory phase, curve reserve or block read was made for the TVL.
      expect(readContract.mock.calls.map(([call]) => (call as { functionName: string }).functionName)).not.toContain('getLaunchedToken');
      expect(readContract.mock.calls.map(([call]) => (call as { functionName: string }).functionName)).not.toContain('realQuoteReserve');
    } finally {
      await pool.query(`UPDATE launches SET protocol_version='v1',quote_asset_address=$1,
        quote_asset_symbol='ETH',quote_asset_decimals=18 WHERE token_address=$2`, [ETH_ADDRESS, goodToken]);
      await pool.query("UPDATE venues SET kind='v3_pool',ref=$1 WHERE id=$2", [goodToken, goodVenueId]);
      await pool.query("UPDATE sources SET status='caught_up',confirmed_to_block=2000 WHERE id=$1", [statsSource]);
      await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = 4663 AND quote_asset_address = $1', [usdg]);
    }
  });

  it('returns real logo/description/website/twitter/launchTimestamp from the launches row, with no RPC call', async () => {
    await pool.query(`UPDATE launches SET logo_uri=$1, description=$2, website_url=$3, twitter_url=$4, launch_timestamp=$5 WHERE token_address=$6`,
      ['ipfs://bafkreitest', 'A real token', 'https://example.com', 'https://x.com/example', 1_700_000_000, goodToken]);
    try {
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      expect(detail?.logoUri).toBe('ipfs://bafkreitest');
      expect(detail?.description).toBe('A real token');
      expect(detail?.websiteUrl).toBe('https://example.com');
      expect(detail?.twitterUrl).toBe('https://x.com/example');
      expect(detail?.launchTimestamp).toBe('1700000000');
    } finally {
      await pool.query(`UPDATE launches SET logo_uri=NULL, description=NULL, website_url=NULL, twitter_url=NULL, launch_timestamp=NULL WHERE token_address=$1`, [goodToken]);
    }
  });

  it('omits description from list items but keeps it on launch detail', async () => {
    await pool.query(`UPDATE launches SET description = $1 WHERE token_address = $2`, ['List vs detail description', goodToken]);
    try {
      const list = await store.listLaunches({ limit: 50, chainId: 4663 });
      const item = list.items.find((i) => i.tokenAddress === goodToken);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty('description');
      const detail = await store.getLaunch(4663, goodToken);
      expect(detail?.description).toBe('List vs detail description');
    } finally {
      await pool.query(`UPDATE launches SET description = NULL WHERE token_address = $1`, [goodToken]);
    }
  });

  it('returns null extended-metadata fields for a launch that never had them indexed', async () => {
    const storeWithRpc = createApiStore(pool);
    const detail = await storeWithRpc.getLaunch(4663, goodToken);
    expect(detail?.logoUri).toBeNull();
    expect(detail?.description).toBeNull();
    expect(detail?.websiteUrl).toBeNull();
    expect(detail?.twitterUrl).toBeNull();
    expect(detail?.launchTimestamp).toBeNull();
  });

  it('picks the chronologically-latest trade by (blockNumber, logIndex) as "current" when two trades share a timestamp', async () => {
    const now = Math.floor(Date.now() / 1000);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,0,$3,$4,0,$5,'buy','1','1',$6,'1','1','V3Swap','user_trade',$1)`,
    [goodToken, goodVenueId, blockHash, '0x' + 'e'.repeat(64), now - 7200, ETH_ADDRESS]);
    // Two trades at the SAME second but different (blockNumber, logIndex) — the one with the
    // higher pair must win as "current", regardless of the order Postgres happens to return rows
    // in (final-review Important 2).
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,11,$3,$4,0,$5,'buy','1','1',$6,'4','1','V3Swap','user_trade',$1),
             (4663,$1,$2,10,$3,$7,0,$5,'buy','1','1',$6,'2','1','V3Swap','user_trade',$1)`,
    [goodToken, goodVenueId, blockHash, '0x' + 'f'.repeat(64), now - 10, ETH_ADDRESS, '0x' + '1'.repeat(64)]);
    try {
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, { readContract: vi.fn() } as never, 100000, new Date());
      const storeWithRpc = createApiStore(pool);
      const detail = await storeWithRpc.getLaunch(4663, goodToken);
      // (4 - 1) / 1 * 100 = 300 — using block 11's price (4), never block 10's price (2), as "current".
      expect(detail?.change1h).toBe('300');
    } finally {
      await pool.query(`DELETE FROM trades WHERE token_address = $1 AND block_number IN (0, 10, 11)`, [goodToken]);
    }
  });

  it('computes a real change1h/change1d from official trades, and null for a launch with none', async () => {
    await refreshLaunchStatsOnce(pool, { readContract: vi.fn() } as never, 100000, new Date());
    const storeWithRpc = createApiStore(pool);
    const detail = await storeWithRpc.getLaunch(4663, goodToken);
    // goodToken's beforeAll fixture seeds exactly one trade "now" — one trade alone can't
    // produce a non-null change1h/1d (no trade exists one window further back).
    expect(detail?.change1h).toBeNull();
    expect(detail?.change1d).toBeNull();
  });

  it('reports a 0 change for a fully covered launch with no trade at all, but keeps unknown when its trades are only unpriced', async () => {
    const noFeedVenue = `4663:v3_pool:${noFeedToken}`;
    await pool.query('DELETE FROM launch_stats');
    await refreshLaunchStatsOnce(pool, rpcClient() as never, 100000, new Date());
    const idle = await createApiStore(pool).getLaunch(4663, noFeedToken);
    expect(idle?.change1h).toBe('0');
    expect(idle?.change1d).toBe('0');
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v3_pool',$2,$3,NULL,1,true) ON CONFLICT (id) DO NOTHING`, [noFeedVenue, noFeedToken, `${statsSource}-trades`]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1,$3,$4,0,$5,'buy','1','1',$6,'V3Swap','user_trade',$1)`,
    [noFeedToken, noFeedVenue, blockHash, '0x' + 'e'.repeat(64), Math.floor(Date.now() / 1000) - 100, noFeedQuote]);
    try {
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, rpcClient() as never, 100000, new Date());
      const pending = await createApiStore(pool).getLaunch(4663, noFeedToken);
      expect(pending?.change1h).toBeNull();
      expect(pending?.change1d).toBeNull();
    } finally {
      await pool.query('DELETE FROM trades WHERE token_address = $1', [noFeedToken]);
      await pool.query('DELETE FROM venues WHERE token_address = $1', [noFeedToken]);
    }
  });

  it('prices a launch with no trade yet from its official curve reserves, and leaves the price unknown when they cannot be read', async () => {
    const idleToken = '0x1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b';
    const curveRef = '0x1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c';
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'Idle','IDL',18,'pons','v1',$1,$1,1003,$3,0,$4,'ETH',18,'trading') ON CONFLICT DO NOTHING`,
    [idleToken, statsSource, '0x' + '3'.repeat(64), ETH_ADDRESS]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'curve',$3,$4,NULL,1,true) ON CONFLICT (id) DO NOTHING`, [`4663:curve:${curveRef}`, idleToken, curveRef, `${statsSource}-trades`]);
    const client = (reservesWork: boolean) => ({
      getBlockNumber: async () => 1500n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'decimals') return 8;
        if (functionName === 'latestRoundData') return [1n, 269170223591n, FRESH_FEED_UPDATED_AT, FRESH_FEED_UPDATED_AT, 1n];
        if (functionName === 'totalSupply') return 1_000_000n * 10n ** 18n;
        if (functionName === 'balanceOf') return 0n;
        if (reservesWork && functionName === 'quoteReserve') return 2n * 10n ** 18n;
        if (reservesWork && functionName === 'tokenReserve') return 1_000_000n * 10n ** 18n;
        throw new Error(`unexpected ${functionName}`);
      },
    });
    try {
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, client(true) as never, 100000, new Date());
      const priced = await createApiStore(pool).getLaunch(4663, idleToken);
      // 2 ETH / 1,000,000 tokens = 0.000002 ETH per token; at 2691.70 USD/ETH that is 0.00538..., FDV = price x 1,000,000 supply.
      expect(Number(priced?.priceUsd)).toBeCloseTo(2 / 1_000_000 * 2691.70223591, 9);
      expect(Number(priced?.fdvUsd)).toBeCloseTo(2 * 2691.70223591, 4);
      await pool.query('DELETE FROM launch_stats');
      const failing = client(false);
      await refreshLaunchStatsOnce(pool, failing as never, 100000, new Date());
      const unknown = await createApiStore(pool).getLaunch(4663, idleToken);
      expect(unknown?.priceUsd).toBeNull();
      expect(unknown?.fdvUsd).toBeNull();
    } finally {
      await pool.query('DELETE FROM venues WHERE token_address = $1', [idleToken]);
      await pool.query('DELETE FROM launch_stats WHERE token_address = $1', [idleToken]);
      await pool.query('DELETE FROM launches WHERE token_address = $1', [idleToken]);
    }
  });

  it('values a graduated launch whose fee and tick spacing are only known from its pool catalog row (the Envio path leaves them null on the launch)', async () => {
    const gradToken = '0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d';
    const hook = '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044';
    const poolId = keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [ETH_ADDRESS as `0x${string}`, gradToken, 0, 200, hook]));
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'Grad','GRD',18,'pons','v2',$1,$1,1004,$3,0,$4,'ETH',18,'graduated') ON CONFLICT DO NOTHING`,
    [gradToken, statsSource, '0x' + '4'.repeat(64), ETH_ADDRESS]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v4_pool',$3,$4,NULL,1,true) ON CONFLICT (id) DO NOTHING`, [`4663:v4_pool:${poolId}`, gradToken, poolId, `${statsSource}-trades`]);
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES (4663,'uniswap_v4',$1,$2,$3,0,200,$4,99,$5,$6,0,true,'caught_up') ON CONFLICT (chain_id,protocol,pool_id) DO NOTHING`,
    [poolId, ETH_ADDRESS, gradToken, hook, '0x' + '5'.repeat(64), '0x' + '6'.repeat(64)]);
    const client = {
      getBlockNumber: async () => 1500n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'decimals') return 8;
        if (functionName === 'latestRoundData') return [1n, 269170223591n, FRESH_FEED_UPDATED_AT, FRESH_FEED_UPDATED_AT, 1n];
        if (functionName === 'totalSupply') return 1_000_000n * 10n ** 18n;
        if (functionName === 'balanceOf') return 0n;
        if (functionName === 'getLaunchedToken') return { exists: true, phase: 2, curve: '0x' + '9'.repeat(40) };
        if (functionName === 'getPoolTVL') return { coreAmount0: 3n * 10n ** 18n, coreAmount1: 500_000n * 10n ** 18n, sqrtPriceX96: 2n ** 96n / 1000n, hasCustomAccounting: false };
        throw new Error(`unexpected ${functionName}`);
      },
    };
    try {
      await pool.query('DELETE FROM launch_stats');
      await refreshLaunchStatsOnce(pool, client as never, 100000, new Date());
      const detail = await createApiStore(pool).getLaunch(4663, gradToken);
      expect(detail?.tvlUnavailableReason).toBeNull();
      expect(Number(detail?.tvlUsd)).toBeGreaterThan(0);
      expect(detail?.priceUsd).not.toBeNull();
    } finally {
      await pool.query('DELETE FROM launch_stats WHERE token_address = $1', [gradToken]);
      await pool.query('DELETE FROM pool_catalog WHERE chain_id = 4663 AND pool_id = $1', [poolId]);
      await pool.query('DELETE FROM venues WHERE token_address = $1', [gradToken]);
      await pool.query('DELETE FROM launches WHERE token_address = $1', [gradToken]);
    }
  });

  it('computes a 1d change from first trade when the launch itself is younger than one day', async () => {
    const now = Math.floor(Date.now() / 1000);
    await pool.query('UPDATE launches SET launch_timestamp=$1 WHERE token_address=$2', [now - 7_200, goodToken]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,price_numerator_raw,price_denominator_raw,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,10,$3,$4,0,$5,'buy','1','1',$6,'1','1','V3Swap','user_trade',$1),
             (4663,$1,$2,11,$3,$7,0,$8,'buy','1','1',$6,'2','1','V3Swap','user_trade',$1)`,
    [goodToken, goodVenueId, blockHash, '0x' + 'e'.repeat(64), now - 7_200, ETH_ADDRESS, '0x' + 'f'.repeat(64), now - 50]);
    try {
      await refreshLaunchStatsOnce(pool, { readContract: rpcClient() } as never, 100000, new Date());
      const detail = await createApiStore(pool, { readContract: rpcClient() } as never).getLaunch(4663, goodToken);
      expect(detail?.change1d).toBe('100');
    } finally {
      await pool.query('DELETE FROM trades WHERE token_address=$1 AND block_number IN (10,11)', [goodToken]);
      await pool.query('UPDATE launches SET launch_timestamp=NULL WHERE token_address=$1', [goodToken]);
    }
  });
});

describe('listLaunches sort=volume24hUsd (global ranking)', () => {
  const rankSource = 'volume-rank-test-source';
  const rankQuote = '0xranka000000000000000000000000000000001';
  const rankFeed = '0xrankfeed00000000000000000000000000f002';
  const launchA = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'; // $300
  const launchB = '0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0'; // $100
  const launchC = '0xc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0'; // zero trades, complete -> "0"
  const launchD = '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0'; // one trade, no round at its position -> null
  const rankBlockHash = '0x' + '9'.repeat(64);
  let rankNow: number;

  beforeAll(async () => {
    rankNow = Math.floor(Date.now() / 1000);
    for (const id of [rankSource, `${rankSource}-trades`]) {
      await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
        VALUES ($1,4663,'v1',$2,0,0,2000,'caught_up') ON CONFLICT DO NOTHING`, [id, launchA]);
    }
    await pool.query(`INSERT INTO envio_chain_progress (chain_id, head_block) VALUES (4663, 2000)
      ON CONFLICT (chain_id) DO UPDATE SET head_block = 2000`);
    for (const [i, token] of [launchA, launchB, launchC, launchD].entries()) {
      await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,name,symbol,token_decimals,
        platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
        quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
        VALUES (4663,$1,$2,$3,$3,18,'pons','v1',$1,$1,$4,$5,0,$6,'RANK',18,'trading') ON CONFLICT DO NOTHING`,
      [token, rankSource, ['A', 'B', 'C', 'D'][i], (2000 + i).toString(), '0x' + `r${i}`.repeat(32), rankQuote]);
      const venueId = `4663:v3_pool:${token}`;
      await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,effective_from_block,official)
        VALUES ($1,4663,$2,'v3_pool',$2,$3,1,true) ON CONFLICT (id) DO NOTHING`, [venueId, token, rankSource]);
    }
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: rankQuote, feedAddress: rankFeed,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
    await upsertPriceRounds(pool, 4663, rankFeed, [
      { roundId: 1n, answerRaw: 100_000_000n, decimals: 8, startedAt: rankNow - 200, updatedAt: rankNow - 200, blockNumber: 1000n, logIndex: 0 },
    ]);
    // A: one trade, 300 quote units @ $1 = $300. Block 1001 (after the round) so it's priced.
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1001,$3,$4,0,$5,'buy','1','300000000000000000000',$6,'V3Swap','user_trade',$1)`,
    [launchA, `4663:v3_pool:${launchA}`, rankBlockHash, '0x' + 'ea'.repeat(32), rankNow - 100, rankQuote]);
    // B: one trade, 100 quote units @ $1 = $100.
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1001,$3,$4,0,$5,'buy','1','100000000000000000000',$6,'V3Swap','user_trade',$1)`,
    [launchB, `4663:v3_pool:${launchB}`, rankBlockHash, '0x' + 'eb'.repeat(32), rankNow - 100, rankQuote]);
    // D: one trade, but at block 500 — BEFORE the round (block 1000), so findRoundAtOrBefore finds nothing.
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,500,$3,$4,0,$5,'buy','1','50000000000000000000',$6,'V3Swap','user_trade',$1)`,
    [launchD, `4663:v3_pool:${launchD}`, rankBlockHash, '0x' + 'ed'.repeat(32), rankNow - 100, rankQuote]);
    // The volume sort reads the published cache, so score the four launches exactly as the worker would.
    const dueAt = new Date(Date.now() - 1_000);
    await pool.query(`INSERT INTO launch_volume24h_jobs (chain_id, token_address, revision, due_at)
      SELECT 4663, token, 1, $2::timestamptz FROM unnest($1::text[]) AS token ON CONFLICT DO NOTHING`,
    [[launchA, launchB, launchC, launchD], dueAt]);
    await refreshDueLaunchVolumes(pool, new Date(), 50, async () => 2000n);
    await markVolumeBackfillComplete(pool, new Date());
    await recordVolumeWorkerHeartbeat(pool, new Date());
  });

  afterAll(async () => {
    for (const token of [launchA, launchB, launchC, launchD]) {
      await pool.query('DELETE FROM trades WHERE token_address = $1', [token]);
      await pool.query('DELETE FROM venues WHERE token_address = $1', [token]);
      await pool.query('DELETE FROM launches WHERE token_address = $1', [token]);
    }
    await pool.query('DELETE FROM sources WHERE id = ANY($1)', [[rankSource, `${rankSource}-trades`]]);
    await pool.query('DELETE FROM quote_usd_feeds WHERE quote_asset_address = $1', [rankQuote]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE feed_address = $1', [rankFeed]);
    await pool.query('DELETE FROM envio_chain_progress WHERE chain_id = 4663');
    await pool.query('DELETE FROM launch_volume24h_usd WHERE token_address = ANY($1)', [[launchA, launchB, launchC, launchD]]);
    await pool.query('DELETE FROM launch_volume24h_jobs WHERE token_address = ANY($1)', [[launchA, launchB, launchC, launchD]]);
    await pool.query('DELETE FROM launch_volume24h_state WHERE id = 1');
  });

  it('ranks launches by real USD volume descending, not by raw quote-unit amounts across different quote assets', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663, sort: 'volume24hUsd' });
    const ranked = page.items.filter((item) => [launchA, launchB, launchC, launchD].includes(item.tokenAddress));
    expect(ranked.map((item) => item.tokenAddress)).toEqual([launchA, launchB, launchC, launchD]);
  });

  it('leaves a launch without a name and symbol out of the volume-ranked list', async () => {
    const before = (await pool.query('SELECT name, symbol FROM launches WHERE token_address = $1', [launchD])).rows[0];
    try {
      await pool.query('UPDATE launches SET name = NULL, symbol = NULL WHERE token_address = $1', [launchD]);
      const page = await store.listLaunches({ limit: 50, chainId: 4663, sort: 'volume24hUsd' });
      const listed = page.items.map((item) => item.tokenAddress);
      expect(listed).not.toContain(launchD);
      expect(listed).toContain(launchA);
    } finally {
      await pool.query('UPDATE launches SET name = $2, symbol = $3 WHERE token_address = $1', [launchD, before.name, before.symbol]);
    }
  });

  it('serves the 24 h USD volume on the launch detail too, not only in the list', async () => {
    const detail = await store.getLaunch(4663, launchA);
    expect(detail?.officialVolume24hUsd).not.toBeNull();
    expect(Number(detail?.officialVolume24hUsd)).toBeGreaterThan(0);
    expect(detail?.officialVolume24hUsdAsOf).not.toBeNull();
    // A launch the ranking has no figure for (a null score) keeps the volume unavailable instead of 0.
    const unscored = await store.getLaunch(4663, tokens[0]);
    expect(unscored?.officialVolume24hUsd).toBeNull();
  });

  it('includes the published 24 h USD volume in the default recent launches list', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663, search: 'A' });
    const launch = page.items.find((item) => item.tokenAddress === launchA);
    expect(launch?.officialVolume24hUsd).toBe('300');
    expect(launch?.officialVolume24hUsdAsOf).not.toBeNull();
  });

  it('gives a known zero-trade launch with complete coverage a real "0", never null', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663, sort: 'volume24hUsd' });
    const zero = page.items.find((item) => item.tokenAddress === launchC);
    expect(zero?.officialVolume24hUsd).toBe('0');
    expect(zero?.officialVolume24hUsdApprox).toBe(false);
  });

  it('gives a launch with a positive trade but a missing historical round a null rank, never an understated partial sum', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663, sort: 'volume24hUsd' });
    const partial = page.items.find((item) => item.tokenAddress === launchD);
    expect(partial?.officialVolume24hUsd).toBeNull();
  });

  it('computes the correct real USD totals for the positive-volume launches', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663, sort: 'volume24hUsd' });
    expect(page.items.find((item) => item.tokenAddress === launchA)?.officialVolume24hUsd).toBe('300');
    expect(page.items.find((item) => item.tokenAddress === launchB)?.officialVolume24hUsd).toBe('100');
  });

  it('paginates with a signed cursor distinct from the recency cursor, and rejects a cursor used with the wrong sort', async () => {
    const first = await store.listLaunches({ limit: 1, chainId: 4663, sort: 'volume24hUsd' });
    expect(first.nextCursor).not.toBeNull();
    const second = await store.listLaunches({ limit: 1, chainId: 4663, sort: 'volume24hUsd', cursor: first.nextCursor! });
    expect(second.items[0]?.tokenAddress).not.toBe(first.items[0]?.tokenAddress);
    await expect(store.listLaunches({ limit: 1, chainId: 4663, sort: 'recent', cursor: first.nextCursor! })).rejects.toThrow();
  });

  it('includes published USD volume in the default recent list without changing recency ordering', async () => {
    const page = await store.listLaunches({ limit: 50, chainId: 4663 });
    const a = page.items.find((item) => item.tokenAddress === launchA);
    expect(a?.officialVolume24hUsd).toBe('300');
    expect(a?.officialVolume24hUsdApprox).toBe(true);
    expect(a?.officialVolume24hUsdAsOf).not.toBeNull();
  });
});

describe('listTransactions', () => {
  const txToken = '0x1616161616161616161616161616161616161616';
  const txSource = 'store-test-transactions';
  const txVenueId = `pons-v2-curve:${txToken}`;
  const officialTxHash = '0x' + 'c'.repeat(64);
  // A stub RPC client so pool-branch decimal resolution (assetDecimals) doesn't need a real chain —
  // mirrors the pattern in stats.integration.test.ts's own rpcClient fixture.
  const txRpcClient = { async readContract({ functionName }: { functionName: string }) {
    if (functionName === 'decimals') return 18;
    throw new Error(`Unexpected ${functionName}`);
  } };
  const storeWithRpc = createApiStore(pool, txRpcClient);

  async function seedOfficialOnly() {
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v2',$2,0,0,0,'backfilling') ON CONFLICT DO NOTHING`, [txSource, txToken]);
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'TxTest','TXT',18,'pons','v2',$1,$1,1,$3,0,$1,'ROBIN',18,'trading') ON CONFLICT DO NOTHING`,
    [txToken, txSource, officialTxHash]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'curve',$2,$3,NULL,1,true) ON CONFLICT (id) DO NOTHING`,
    [txVenueId, txToken, txSource]);
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,1,$3,$4,0,1700000000,'buy','1000000000000000000','2000000000000000000',$1,'CurveBuy','user_trade',$1)
      ON CONFLICT DO NOTHING`,
    [txToken, txVenueId, blockHash, officialTxHash]);
  }

  afterEach(async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [txToken]);
    await pool.query('DELETE FROM pool_trades WHERE chain_id = 4663 AND trader_address = $1', [txToken]);
    await pool.query('DELETE FROM pool_members WHERE chain_id = 4663 AND token_address = $1', [txToken]);
    await pool.query('DELETE FROM pool_catalog WHERE chain_id = 4663 AND (currency0 = $1 OR currency1 = $1)', [txToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [txToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [txToken]);
    await pool.query('DELETE FROM sources WHERE id = $1', [txSource]);
  });

  it('returns only official trades for a token with no other pools, same shape as listTrades', async () => {
    await seedOfficialOnly();
    const page = await store.listTransactions(4663, txToken, { limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ source: 'official', venueId: txVenueId, pool: null,
      side: 'buy', tokenAmount: '1', quoteAmount: '2', usdValueStatus: 'unavailable' });
    expect(page.nextCursor).toBeNull();
  });

  it('excludes a pool that is also the official venue from the pool branch — no double-counted swap', async () => {
    await seedOfficialOnly();
    const v4PoolId = `0x${'d'.repeat(64)}`;
    const quote = '0x0000000000000000000000000000000000000000';
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES (4663,'uniswap_v4',$1,$2,$3,3000,60,$4,2,$5,$6,0,true,'caught_up') ON CONFLICT DO NOTHING`,
    [v4PoolId, txToken < quote ? txToken : quote, txToken < quote ? quote : txToken, quote, blockHash, officialTxHash]);
    await pool.query(`INSERT INTO pool_members (chain_id,protocol,pool_id,token_address) VALUES (4663,'uniswap_v4',$1,$2) ON CONFLICT DO NOTHING`,
      [v4PoolId, txToken]);
    // The venue row IS this same pool_id as its `ref`, marked official — this is exactly the
    // Pons-graduated-V4-pool case the exclusion must catch.
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v4_pool',$3,$4,2,true) ON CONFLICT (id) DO NOTHING`,
      [`pons-v2-v4:${txToken}`, txToken, v4PoolId, txSource]);
    await pool.query(`INSERT INTO pool_trades (chain_id,tx_hash,log_index,protocol,pool_id,block_number,block_hash,timestamp,
      amount0_raw,amount1_raw,sqrt_price_x96,trader_address,sender_address,fee)
      VALUES (4663,$1,1,'uniswap_v4',$2,2,$3,1700000100,'-1000000000000000000','2000000000000000000','79228162514264337593543950336',$4,$4,3000)
      ON CONFLICT DO NOTHING`,
    [officialTxHash, v4PoolId, blockHash, txToken]);

    const page = await store.listTransactions(4663, txToken, { limit: 10 });
    expect(page.items.filter((item) => item.source === 'pool')).toHaveLength(0);

    await pool.query('DELETE FROM pool_trades WHERE pool_id = $1', [v4PoolId]);
    await pool.query('DELETE FROM venues WHERE id = $1', [`pons-v2-v4:${txToken}`]);
    await pool.query('DELETE FROM pool_members WHERE pool_id = $1', [v4PoolId]);
    await pool.query('DELETE FROM pool_catalog WHERE pool_id = $1', [v4PoolId]);
  });

  it('interleaves official and pool rows by (block, tx, logIndex) and paginates the merged sequence without gaps or repeats', async () => {
    await seedOfficialOnly(); // block_number=1, tx=officialTxHash, log_index=0, side=buy
    const otherPoolId = `0x${'e'.repeat(64)}`;
    const quote = '0x0000000000000000000000000000000000000000';
    const poolTx = '0x' + 'f'.repeat(64);
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES (4663,'uniswap_v4',$1,$2,$3,3000,60,$4,0,$5,$6,0,true,'caught_up') ON CONFLICT DO NOTHING`,
    [otherPoolId, txToken < quote ? txToken : quote, txToken < quote ? quote : txToken, quote, blockHash, poolTx]);
    await pool.query(`INSERT INTO pool_members (chain_id,protocol,pool_id,token_address) VALUES (4663,'uniswap_v4',$1,$2) ON CONFLICT DO NOTHING`,
      [otherPoolId, txToken]);
    // block_number=2, i.e. AFTER the official trade at block 1 — must sort first (DESC).
    await pool.query(`INSERT INTO pool_trades (chain_id,tx_hash,log_index,protocol,pool_id,block_number,block_hash,timestamp,
      amount0_raw,amount1_raw,sqrt_price_x96,trader_address,sender_address,fee)
      VALUES (4663,$1,0,'uniswap_v4',$2,2,$3,1700000200,'-1000000000000000000','2000000000000000000','79228162514264337593543950336',$4,$4,3000)
      ON CONFLICT DO NOTHING`,
    [poolTx, otherPoolId, blockHash, txToken]);

    const first = await store.listTransactions(4663, txToken, { limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]!.source).toBe('pool'); // block 2, newest first
    // txToken is currency1 here (quote 0x0000... < txToken 0x1616...); amount1_raw is positive
    // (+2e18), i.e. the trader's txToken balance increased — a buy (final-review Critical 1).
    expect(first.items[0]!.side).toBe('buy');
    expect(first.nextCursor).not.toBeNull();
    const second = await store.listTransactions(4663, txToken, { limit: 1, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]!.source).toBe('official'); // block 1
    expect(second.nextCursor).toBeNull();

    await pool.query('DELETE FROM pool_trades WHERE pool_id = $1', [otherPoolId]);
    await pool.query('DELETE FROM pool_members WHERE pool_id = $1', [otherPoolId]);
    await pool.query('DELETE FROM pool_catalog WHERE pool_id = $1', [otherPoolId]);
  });

  it('labels a pool-sell correctly when the launch token is currency0 (opposite orientation from the interleave test above)', async () => {
    await seedOfficialOnly();
    const poolId = `0x${'1'.repeat(64)}`;
    const other = '0xffffffffffffffffffffffffffffffffffffffff'; // > txToken, so txToken is currency0
    const poolTx = '0x' + '2'.repeat(64);
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES (4663,'uniswap_v4',$1,$2,$3,3000,60,$4,5,$5,$6,0,true,'caught_up') ON CONFLICT DO NOTHING`,
    [poolId, txToken, other, other, blockHash, poolTx]);
    await pool.query(`INSERT INTO pool_members (chain_id,protocol,pool_id,token_address) VALUES (4663,'uniswap_v4',$1,$2) ON CONFLICT DO NOTHING`,
      [poolId, txToken]);
    // txToken is currency0 here; amount0_raw is negative (-3e18) — the trader's txToken balance
    // decreased, a sell. amount1_raw (currency1/quote) is positive (+7e18).
    await pool.query(`INSERT INTO pool_trades (chain_id,tx_hash,log_index,protocol,pool_id,block_number,block_hash,timestamp,
      amount0_raw,amount1_raw,sqrt_price_x96,trader_address,sender_address,fee)
      VALUES (4663,$1,0,'uniswap_v4',$2,5,$3,1700000050,'-3000000000000000000','7000000000000000000','79228162514264337593543950336',$4,$4,3000)
      ON CONFLICT DO NOTHING`,
    [poolTx, poolId, blockHash, txToken]);

    const page = await storeWithRpc.listTransactions(4663, txToken, { limit: 10 });
    const row = page.items.find((item) => item.source === 'pool')!;
    expect(row).toMatchObject({ side: 'sell', tokenAmount: '3', quoteAmount: '7', quoteAssetAddress: other });

    await pool.query('DELETE FROM pool_trades WHERE pool_id = $1', [poolId]);
    await pool.query('DELETE FROM pool_members WHERE pool_id = $1', [poolId]);
    await pool.query('DELETE FROM pool_catalog WHERE pool_id = $1', [poolId]);
  });

  it('values a pool row at its historical quote price, same as an official row', async () => {
    await seedOfficialOnly();
    const poolId = `0x${'3'.repeat(64)}`;
    const quote = '0x0000000000000000000000000000000000000000'; // ETH, < txToken
    const poolTx = '0x' + '4'.repeat(64);
    const feed = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES (4663,'uniswap_v4',$1,$2,$3,3000,60,$4,6,$5,$6,0,true,'caught_up') ON CONFLICT DO NOTHING`,
    [poolId, quote, txToken, quote, blockHash, poolTx]);
    await pool.query(`INSERT INTO pool_members (chain_id,protocol,pool_id,token_address) VALUES (4663,'uniswap_v4',$1,$2) ON CONFLICT DO NOTHING`,
      [poolId, txToken]);
    await pool.query(`INSERT INTO pool_trades (chain_id,tx_hash,log_index,protocol,pool_id,block_number,block_hash,timestamp,
      amount0_raw,amount1_raw,sqrt_price_x96,trader_address,sender_address,fee)
      VALUES (4663,$1,0,'uniswap_v4',$2,6,$3,1700000060,'-1000000000000000000','5000000000000000000','79228162514264337593543950336',$4,$4,3000)
      ON CONFLICT DO NOTHING`,
    [poolTx, poolId, blockHash, txToken]);
    await upsertQuoteFeed(pool, { chainId: 4663, quoteAssetAddress: quote as `0x${string}`, feedAddress: feed as `0x${string}`,
      aggregatorAddress: null, discoverySource: 'test', verificationStatus: 'verified', now: new Date() });
    await upsertPriceRounds(pool, 4663, feed, [
      { roundId: 1n, answerRaw: 300000000000n, decimals: 8, startedAt: 1700000000, updatedAt: 1700000000, blockNumber: 0n, logIndex: 0 },
    ]);

    const page = await storeWithRpc.listTransactions(4663, txToken, { limit: 10 });
    const row = page.items.find((item) => item.source === 'pool')!;
    expect(row.usdValueStatus).toBe('priced');
    expect(Number(row.usdValue)).toBeCloseTo(3000, 2); // 1 ETH quote amount * $3000/ETH

    await pool.query('DELETE FROM pool_trades WHERE pool_id = $1', [poolId]);
    await pool.query('DELETE FROM pool_members WHERE pool_id = $1', [poolId]);
    await pool.query('DELETE FROM pool_catalog WHERE pool_id = $1', [poolId]);
    await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = 4663 AND feed_address = $1', [feed]);
    await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = 4663 AND quote_asset_address = $1', [quote]);
  });

  it('never pulls another chain\'s pool swaps into this token\'s feed, even for the same token address', async () => {
    await seedOfficialOnly();
    const otherChainId = 999999;
    const poolId = `0x${'5'.repeat(64)}`;
    const other = '0xdddddddddddddddddddddddddddddddddddddddd';
    const poolTx = '0x' + '6'.repeat(64);
    await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
      block_number,block_hash,tx_hash,log_index,verified,coverage_status)
      VALUES ($1,'uniswap_v4',$2,$3,$4,3000,60,$5,7,$6,$7,0,true,'caught_up') ON CONFLICT DO NOTHING`,
    [otherChainId, poolId, txToken, other, other, blockHash, poolTx]);
    await pool.query(`INSERT INTO pool_members (chain_id,protocol,pool_id,token_address) VALUES ($1,'uniswap_v4',$2,$3) ON CONFLICT DO NOTHING`,
      [otherChainId, poolId, txToken]);
    await pool.query(`INSERT INTO pool_trades (chain_id,tx_hash,log_index,protocol,pool_id,block_number,block_hash,timestamp,
      amount0_raw,amount1_raw,sqrt_price_x96,trader_address,sender_address,fee)
      VALUES ($1,$2,0,'uniswap_v4',$3,7,$4,1700000070,'1000000000000000000','-1000000000000000000','79228162514264337593543950336',$5,$5,3000)
      ON CONFLICT DO NOTHING`,
    [otherChainId, poolTx, poolId, blockHash, txToken]);

    const page = await store.listTransactions(4663, txToken, { limit: 10 });
    expect(page.items.filter((item) => item.source === 'pool')).toHaveLength(0);

    await pool.query('DELETE FROM pool_trades WHERE chain_id = $1 AND pool_id = $2', [otherChainId, poolId]);
    await pool.query('DELETE FROM pool_members WHERE chain_id = $1 AND pool_id = $2', [otherChainId, poolId]);
    await pool.query('DELETE FROM pool_catalog WHERE chain_id = $1 AND pool_id = $2', [otherChainId, poolId]);
  });
});

// A launch with trades on both its bonding curve and its V4 pool, shared by the curve-scoped tests below.
describe('venue=curve scoping', () => {
  const scopedToken = '0x1717171717171717171717171717171717171717';
  const scopedSource = 'store-test-curve-scope';
  const curveVenueId = `pons-v2-curve:${scopedToken}`;
  const v4VenueId = `pons-v2-v4:${scopedToken}`;
  const curveTx = '0x' + 'd'.repeat(64);
  const v4Tx = '0x' + 'e'.repeat(64);

  async function seedTwoVenues(options: { curveEnded?: boolean } = {}) {
    await pool.query(`INSERT INTO sources (id,chain_id,version,factory_address,start_block,scanned_to_block,confirmed_to_block,status)
      VALUES ($1,4663,'v2',$2,0,0,0,'backfilling') ON CONFLICT DO NOTHING`, [scopedSource, scopedToken]);
    await pool.query(`INSERT INTO launches (chain_id,token_address,source_id,source_log_id,name,symbol,token_decimals,
      platform,protocol_version,factory_address,deployer_address,launch_block,launch_tx_hash,launch_log_index,
      quote_asset_address,quote_asset_symbol,quote_asset_decimals,lifecycle_status)
      VALUES (4663,$1,$2,NULL,'Scoped','SCP',18,'pons','v2',$1,$1,1,$3,0,$1,'ROBIN',18,'graduated') ON CONFLICT DO NOTHING`,
    [scopedToken, scopedSource, curveTx]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,effective_to_block,official)
      VALUES ($1,4663,$2,'curve',$2,$3,NULL,1,$4,true) ON CONFLICT (id) DO NOTHING`,
    [curveVenueId, scopedToken, scopedSource, options.curveEnded ? 2 : null]);
    await pool.query(`INSERT INTO venues (id,chain_id,token_address,kind,ref,source_id,source_log_id,effective_from_block,official)
      VALUES ($1,4663,$2,'v4_pool',$3,$4,NULL,2,true) ON CONFLICT (id) DO NOTHING`,
    [v4VenueId, scopedToken, '0x' + '9'.repeat(64), scopedSource]);
    const now = Math.floor(Date.now() / 1000);
    for (const [venueId, tx, block, timestamp, quoteRaw] of [
      [curveVenueId, curveTx, 1, now - 60, '2000000000000000000'],
      [v4VenueId, v4Tx, 2, now - 30, '5000000000000000000'],
    ] as const) {
      await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
        side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address,
        price_numerator_raw,price_denominator_raw)
        VALUES (4663,$1,$2,$3,$4,$5,0,$6,'buy','1000000000000000000',$7::numeric,$1,'Swap','user_trade',$1,$7::numeric,'1000000000000000000')
        ON CONFLICT DO NOTHING`, [scopedToken, venueId, block, blockHash, tx, timestamp, quoteRaw]);
    }
  }

  afterEach(async () => {
    await pool.query('DELETE FROM trades WHERE token_address = $1', [scopedToken]);
    await pool.query('DELETE FROM venues WHERE token_address = $1', [scopedToken]);
    await pool.query('DELETE FROM launches WHERE token_address = $1', [scopedToken]);
    await pool.query('DELETE FROM sources WHERE id = $1', [scopedSource]);
  });

  it('listTrades returns every official trade unscoped, and only the curve venue\'s with venue=curve', async () => {
    await seedTwoVenues();
    const all = await store.listTrades(4663, scopedToken, { limit: 10 });
    expect(all.items.map((item) => item.venueId).sort()).toEqual([curveVenueId, v4VenueId].sort());
    const curveOnly = await store.listTrades(4663, scopedToken, { limit: 10, venue: 'curve' });
    expect(curveOnly.items.map((item) => item.venueId)).toEqual([curveVenueId]);
  });

  it('listCandles with venue=curve is built from curve trades only and ignores the pre-aggregated cache', async () => {
    await seedTwoVenues();
    const bucket = Math.floor(Date.now() / 1000 / 3600) * 3600;
    const previous = (await pool.query('SELECT backfill_complete FROM candle_cache_state WHERE id = 1')).rows[0] as { backfill_complete: boolean } | undefined;
    await pool.query(`INSERT INTO candle_cache_state (id, backfill_complete) VALUES (1, true)
      ON CONFLICT (id) DO UPDATE SET backfill_complete = true`);
    // A cached row that disagrees with the trades: if the curve-scoped call read the cache it would report 999 ROBIN.
    // Inserting trades marks their buckets dirty, which makes the cache skip them; clear that so the cached row is readable.
    await pool.query('DELETE FROM candle_dirty_buckets WHERE token_address = $1', [scopedToken]);
    await pool.query(`INSERT INTO candles (chain_id, token_address, interval_seconds, bucket_start, open, high, low, close, quote_volume_raw)
      VALUES (4663, $1, 3600, $2, '1', '1', '1', '1', '999000000000000000000') ON CONFLICT DO NOTHING`, [scopedToken, bucket]);
    try {
      const cached = await store.listCandles(4663, scopedToken, 3600);
      expect(cached.items.map((candle) => candle.quoteVolume)).toContain('999');
      const curveOnly = await store.listCandles(4663, scopedToken, 3600, undefined, 'curve');
      expect(curveOnly.items.reduce((sum, candle) => sum + Number(candle.quoteVolume), 0)).toBe(2);
    } finally {
      await pool.query('DELETE FROM candles WHERE token_address = $1', [scopedToken]);
      await pool.query('DELETE FROM candle_dirty_buckets WHERE token_address = $1', [scopedToken]);
      await pool.query('UPDATE candle_cache_state SET backfill_complete = $1 WHERE id = 1', [previous?.backfill_complete ?? false]);
    }
  });

  it('shows committed trades in a dirty cached candle before the worker runs', async () => {
    await seedTwoVenues();
    const previous = (await pool.query('SELECT backfill_complete FROM candle_cache_state WHERE id = 1')).rows[0] as { backfill_complete: boolean } | undefined;
    await pool.query(`INSERT INTO candle_cache_state (id, backfill_complete) VALUES (1, true)
      ON CONFLICT (id) DO UPDATE SET backfill_complete = true`);
    try {
      const page = await store.listCandles(4663, scopedToken, 3600);
      expect(page.items.reduce((sum, candle) => sum + Number(candle.quoteVolume), 0)).toBe(7);
    } finally {
      await pool.query('DELETE FROM candle_dirty_buckets WHERE token_address = $1', [scopedToken]);
      await pool.query('UPDATE candle_cache_state SET backfill_complete = $1 WHERE id = 1', [previous?.backfill_complete ?? false]);
    }
  });

  it('invalidates cached launch history on trade.created before the stats worker runs', async () => {
    await seedTwoVenues();
    const bus = new ApiEventBus();
    const liveStore = createApiStore(pool, undefined, bus);
    const window = { intervalSeconds: 3600, buckets: 1 };
    const first = await liveStore.listLaunchHistory!(4663, scopedToken, window);
    const hash = `0x${'8'.repeat(64)}`;
    try {
      await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
        side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address,
        price_numerator_raw,price_denominator_raw)
        VALUES (4663,$1,$2,3,$3,$4,1,$5,'buy','1000000000000000000','1000000000000000000',$1,'Swap','user_trade',$1,'1000000000000000000','1000000000000000000')`,
      [scopedToken, curveVenueId, blockHash, hash, Math.floor(Date.now() / 1000)]);
      bus.publish({ type: 'trade.created', chainId: 4663, tokenAddress: scopedToken });
      const after = await liveStore.listLaunchHistory!(4663, scopedToken, window);
      expect(after?.items.at(-1)?.tradeCount).toBeGreaterThan(first?.items.at(-1)?.tradeCount ?? 0);
    } finally {
      await pool.query('DELETE FROM trades WHERE tx_hash=$1', [hash]);
    }
  });

  it('getCurveSummary counts only the curve venue\'s last-24h trades and reports whether the curve is still active', async () => {
    await seedTwoVenues();
    const old = Math.floor(Date.now() / 1000) - 3 * 86_400;
    await pool.query(`INSERT INTO trades (chain_id,token_address,venue_id,block_number,block_hash,tx_hash,log_index,timestamp,
      side,token_amount_raw,quote_amount_raw,quote_asset_address,source_event,activity_kind,trader_address)
      VALUES (4663,$1,$2,0,$3,$4,1,$5,'buy','1000000000000000000','7000000000000000000',$1,'Swap','user_trade',$1)`,
    [scopedToken, curveVenueId, blockHash, '0x' + 'f'.repeat(64), old]);
    const summary = await store.getCurveSummary!(4663, scopedToken);
    expect(summary).toMatchObject({ venueId: curveVenueId, curveAddress: scopedToken, active: true, volume24hQuote: '2', tradeCount24h: 1, lastPriceQuote: '2' });
    await pool.query('UPDATE venues SET effective_to_block = 2 WHERE id = $1', [curveVenueId]);
    expect((await store.getCurveSummary!(4663, scopedToken))?.active).toBe(false);
  });

  it('getCurveSummary is null for a launch with no curve venue', async () => {
    await seedTwoVenues();
    await pool.query('DELETE FROM trades WHERE venue_id = $1', [curveVenueId]);
    await pool.query('DELETE FROM venues WHERE id = $1', [curveVenueId]);
    expect(await store.getCurveSummary!(4663, scopedToken)).toBeNull();
  });

  it('listTransactions with venue=curve returns only curve official rows and never other-pool swaps', async () => {
    await seedTwoVenues();
    const page = await store.listTransactions(4663, scopedToken, { limit: 10, venue: 'curve' });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ source: 'official', venueId: curveVenueId });
  });
});
