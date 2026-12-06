import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { __resetUsdPriceCacheForTests, readUsdPrice, readUsdPriceAtBlock } from '../usdPricing.js';
import { valueTradeUsd } from './tradeValuation.js';
import { maintainRollingWindows } from './priceEnrichment.js';
import { STOCK_REFERENCE_SOURCE, syncStockReferenceFeeds, type StockReferenceDeps } from './stockReference.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://launchpad:launchpad_local@127.0.0.1:55432/launchpad_test';
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Integration tests require a database ending in _test');
const pool = new Pool({ connectionString: databaseUrl });

// A private chain id keeps this file from touching (or being touched by) other test files' feeds and pools.
const CHAIN = 900_046;
const STOCK = '0x5e81213613b6b86eab4c6c50d718d34359459786';
const OTHER = '0x1111111111111111111111111111111111111111';
const POOL_ID = '0xstockreferencepool';
const NOW = Date.UTC(2026, 9, 15, 15, 10) / 1000;

const bars = (closes: [string, string][]) => ({ results: [{ historicals: closes.map(([begins_at, close_price]) => ({ begins_at, close_price })) }] });
// One block per second, so a timestamp maps to the block of the same number.
const locate = async (seconds: number) => ({ block: BigInt(seconds), timestamp: seconds });

function deps(overrides: Partial<StockReferenceDeps> = {}): StockReferenceDeps {
  return {
    fetchJson: async (url) => url.includes('interval=hour')
      ? bars([['2026-10-15T13:00:00Z', '200.000000'], ['2026-10-15T14:00:00Z', '205.000000']])
      : bars([['2026-10-15T15:00:00Z', '208.570000'], ['2026-10-15T15:05:00Z', '999.000000']]),
    symbolOf: async (address) => (address === STOCK ? 'TTWO' : null),
    locate,
    ...overrides,
  };
}

async function clean() {
  await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM price_jobs WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM pool_catalog WHERE chain_id = $1', [CHAIN]);
}

beforeEach(async () => {
  __resetUsdPriceCacheForTests();
  await clean();
  await pool.query(
    `INSERT INTO pool_catalog (chain_id, protocol, pool_id, currency0, currency1, fee, tick_spacing, hooks, block_number, block_hash, tx_hash, log_index, verified)
     VALUES ($1, 'uniswap_v4', $2, $3, $4, 3000, 60, '0x0000000000000000000000000000000000000000', 1, '0xhash', '0xtx', 0, true)`,
    [CHAIN, POOL_ID, OTHER, STOCK]);
});
afterAll(async () => { await clean(); await pool.end(); });

describe('syncStockReferenceFeeds', () => {
  it('registers an uncovered stock, stores its finished bars and prices it from the newest round', async () => {
    const report = await syncStockReferenceFeeds(pool, CHAIN, deps(), new Date(NOW * 1000));
    expect(report).toMatchObject({ registered: 1, feeds: 1 });

    const feed = await pool.query('SELECT feed_address, discovery_source, aggregator_address FROM quote_usd_feeds WHERE chain_id = $1', [CHAIN]);
    expect(feed.rows).toEqual([{ feed_address: STOCK, discovery_source: STOCK_REFERENCE_SOURCE, aggregator_address: null }]);
    // Two hourly bars (ending 14:00 and 15:00) and two 5-minute bars (ending 15:05 and 15:10); all have closed by 15:10.
    const rounds = await pool.query('SELECT updated_at, answer_raw FROM quote_usd_price_rounds WHERE chain_id = $1 ORDER BY updated_at', [CHAIN]);
    expect(rounds.rows.map((row) => Number(row.answer_raw) / 1e8)).toEqual([200, 205, 208.57, 999]);

    const price = await readUsdPrice(pool, { readContract: async () => { throw new Error('must not read a contract'); } }, CHAIN, STOCK, () => NOW * 1000);
    expect(price?.priceUsd).toBe(999);
  });

  it('is idempotent: a second pass stores nothing new', async () => {
    await syncStockReferenceFeeds(pool, CHAIN, deps(), new Date(NOW * 1000));
    const second = await syncStockReferenceFeeds(pool, CHAIN, deps(), new Date(NOW * 1000));
    expect(second.inserted).toBe(0);
    expect(second.registered).toBe(0);
  });

  it('does not register an asset whose symbol the price API does not serve, nor an unknown asset', async () => {
    const report = await syncStockReferenceFeeds(pool, CHAIN, deps({ fetchJson: async () => ({ results: [] }) }), new Date(NOW * 1000));
    expect(report.registered).toBe(0);
    expect((await pool.query('SELECT 1 FROM quote_usd_feeds WHERE chain_id = $1', [CHAIN])).rowCount).toBe(0);
  });

  it('values a trade with the last round before it and refuses a round older than 24 hours', async () => {
    await syncStockReferenceFeeds(pool, CHAIN, deps(), new Date(NOW * 1000));
    const trade = { timestamp: NOW - 100, quoteAmountRaw: 10n ** 18n, quoteAssetDecimals: 18, blockNumber: BigInt(NOW - 100), logIndex: 3 };
    // 100 s before 15:10: the 15:10 round does not exist yet for this trade, the 15:05 round (208.57) is the newest before it.
    expect(await valueTradeUsd(pool, CHAIN, STOCK, trade)).toEqual({ status: 'priced', usdValue: '208.57' });
    const stale = await valueTradeUsd(pool, CHAIN, STOCK, { ...trade, timestamp: NOW + 3 * 86_400, blockNumber: BigInt(NOW + 3 * 86_400) });
    expect(stale.status).not.toBe('priced');
    const atBlock = await readUsdPriceAtBlock(pool, { readContract: async () => { throw new Error('no contract'); } }, CHAIN, STOCK, BigInt(NOW), NOW);
    expect(atBlock).toBe(999);
  });

  it('is left out of the on-chain round backfill windows', async () => {
    await syncStockReferenceFeeds(pool, CHAIN, deps(), new Date(NOW * 1000));
    expect(await maintainRollingWindows(pool, CHAIN, new Date(NOW * 1000))).toBe(0);
  });

  it('fills weekend 24/7 bars for known-seed tokenized-equity Chainlink feeds (e.g. NVDA) when stale > 12h', async () => {
    const seededEquity = '0x000000000000000000000000000000000000e901';
    const seededFeed = '0x000000000000000000000000000000000000f901';
    try {
      await pool.query(
        `INSERT INTO quote_usd_feeds (chain_id, quote_asset_address, feed_address, aggregator_address, discovery_source, verification_status, last_checked_at)
         VALUES ($1, $2, $3, $3, 'known-seed-2026-10-04', 'verified', now())`,
        [CHAIN, seededEquity, seededFeed],
      );
      const baseDeps = deps();
      await syncStockReferenceFeeds(pool, CHAIN, {
        ...baseDeps,
        symbolOf: async (address) => (address.toLowerCase() === seededEquity ? 'NVDA' : baseDeps.symbolOf(address)),
      }, new Date(NOW * 1000));
      const rounds = await pool.query(
        `SELECT answer_raw, decimals FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2 ORDER BY updated_at DESC LIMIT 1`,
        [CHAIN, seededFeed],
      );
      expect(rounds.rows).toHaveLength(1);
      expect(Number(rounds.rows[0].answer_raw)).toBeGreaterThan(0);
    } finally {
      await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2', [CHAIN, seededFeed]);
      await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = $1 AND quote_asset_address = $2', [CHAIN, seededEquity]);
    }
  });

  it('bridges 24.5h Sat-to-Sun and 55h Fri-to-Mon market-closure gaps but leaves >96h dead feeds unbridged', async () => {
    const spyAsset = '0x000000000000000000000000000000000000e902';
    const spyFeed = '0x000000000000000000000000000000000000f902';
    const deadAsset = '0x000000000000000000000000000000000000e903';
    const deadFeed = '0x000000000000000000000000000000000000f903';
    const tSat = NOW - 30 * 3600; // Sat 09:10
    const tSun = tSat + 24.5 * 3600; // Sun 09:40 (24.5h > 24h max price age)
    const tDead = NOW - 120 * 3600; // 5 days old (> 96h ceiling)
    try {
      await pool.query(
        `INSERT INTO quote_usd_feeds (chain_id, quote_asset_address, feed_address, aggregator_address, discovery_source, verification_status, last_checked_at)
         VALUES ($1, $2, $3, $3, 'directory', 'verified', now()),
                ($1, $4, $5, $5, 'directory', 'verified', now())`,
        [CHAIN, spyAsset, spyFeed, deadAsset, deadFeed],
      );
      await pool.query(
        `INSERT INTO quote_usd_price_rounds (chain_id, feed_address, round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index)
         VALUES ($1, $2, 100, 72327200000, 8, $3::int, $3::int, $3::bigint, 1),
                ($1, $2, 101, 72327200000, 8, $4::int, $4::int, $4::bigint, 1),
                ($1, $5, 200, 50000000000, 8, $6::int, $6::int, $6::bigint, 1)`,
        [CHAIN, spyFeed, tSat, tSun, deadFeed, tDead],
      );
      const baseDeps = deps({ fetchJson: async () => ({ results: [{ historicals: [] }] }) });
      await syncStockReferenceFeeds(pool, CHAIN, {
        ...baseDeps,
        symbolOf: async (address) => {
          if (address.toLowerCase() === spyAsset) return 'SPY';
          if (address.toLowerCase() === deadAsset) return 'DEAD';
          return null;
        },
      }, new Date(NOW * 1000));

      // Trade 24h20m after Saturday close is now priced via the bridged 12h carry-forward tick!
      const sundayTradeTs = tSat + 24 * 3600 + 1200;
      const valued = await valueTradeUsd(pool, CHAIN, spyAsset, {
        timestamp: sundayTradeTs, quoteAmountRaw: 10n ** 18n, quoteAssetDecimals: 18,
        blockNumber: BigInt(sundayTradeTs), logIndex: 5,
      });
      expect(valued).toEqual({ status: 'priced', usdValue: '723.272' });

      // Dead feed (> 96h stale) must NOT be bridged and must still fail closed!
      const deadRounds = await pool.query(
        'SELECT count(*)::int AS cnt FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2',
        [CHAIN, deadFeed],
      );
      expect(deadRounds.rows[0].cnt).toBe(1);
    } finally {
      await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address IN ($2, $3)', [CHAIN, spyFeed, deadFeed]);
      await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = $1 AND quote_asset_address IN ($2, $3)', [CHAIN, spyAsset, deadAsset]);
    }
  });

  it('never self-bootstraps synthetic carry-forward rounds across repeated ticks: a dead feed fails closed past 96h', async () => {
    const asset = '0x000000000000000000000000000000000000e904';
    const feed = '0x000000000000000000000000000000000000f904';
    const t0 = NOW;
    try {
      await pool.query(
        `INSERT INTO quote_usd_feeds (chain_id, quote_asset_address, feed_address, aggregator_address, discovery_source, verification_status, last_checked_at)
         VALUES ($1, $2, $3, $3, 'directory', 'verified', now())`,
        [CHAIN, asset, feed],
      );
      await pool.query(
        `INSERT INTO quote_usd_price_rounds (chain_id, feed_address, round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index)
         VALUES ($1, $2, 500, 10000000000, 8, $3::int, $3::int, $3::bigint, 1)`,
        [CHAIN, feed, t0],
      );
      const baseDeps = deps({
        fetchJson: async () => ({ results: [{ historicals: [] }] }),
        symbolOf: async (address) => (address.toLowerCase() === asset ? 'NVDA' : null),
      });
      // Advance wall clock repeatedly every 12h well past 96h (simulating a permanently dead feed).
      for (const hours of [20, 32, 44, 56, 68, 80, 92, 104, 120, 144]) {
        await syncStockReferenceFeeds(pool, CHAIN, baseDeps, new Date((t0 + hours * 3600) * 1000));
      }
      // At t0 + 97h (past the 96h closure ceiling), the feed MUST fail closed!
      const after96h = t0 + 97 * 3600;
      const pricedAfter96h = await valueTradeUsd(pool, CHAIN, asset, {
        timestamp: after96h, quoteAmountRaw: 10n ** 18n, quoteAssetDecimals: 18,
        blockNumber: BigInt(after96h), logIndex: 5,
      });
      expect(pricedAfter96h.status).not.toBe('priced');
    } finally {
      await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2', [CHAIN, feed]);
      await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = $1 AND quote_asset_address = $2', [CHAIN, asset]);
    }
  });

  it('backfills 1-year daily bars (span=year) when first_trade is older than 90 days', async () => {
    const asset = '0x000000000000000000000000000000000000e905';
    const token = '0x000000000000000000000000000000000000a905';
    const sourceId = `stock-ref-year-src-${CHAIN}`;
    const venue = `stock-ref-year-venue-${CHAIN}`;
    const oldTradeTs = NOW - 180 * 86_400; // 180 days ago (> 90d hourly window, < 365d year window)
    const oldBarBegin = Math.floor((oldTradeTs - 86_400) / 86_400) * 86_400;
    const requestedUrls: string[] = [];
    try {
      await pool.query(
        `INSERT INTO sources (id, chain_id, version, factory_address, start_block, scanned_to_block, confirmed_to_block, status)
         VALUES ($1, $2, 'v2', $3, 0, 0, 0, 'caught_up') ON CONFLICT DO NOTHING`,
        [sourceId, CHAIN, OTHER],
      );
      await pool.query(
        `INSERT INTO quote_usd_feeds (chain_id, quote_asset_address, feed_address, aggregator_address, discovery_source, verification_status, last_checked_at)
         VALUES ($1, $2, $2, NULL, 'stock-reference', 'verified', now())`,
        [CHAIN, asset],
      );
      await pool.query(
        `INSERT INTO launches (chain_id, token_address, source_id, name, symbol, token_decimals, platform, protocol_version, factory_address, deployer_address,
           launch_block, launch_tx_hash, launch_log_index, quote_asset_address, quote_asset_symbol, quote_asset_decimals, lifecycle_status)
         VALUES ($1, $2, $3, 'YearStock', 'YSTK', 18, 'pons', 'v2', $4, $4, 1, $5, 0, $6, 'AAPL', 18, 'trading')`,
        [CHAIN, token, sourceId, OTHER, `0x${'c1'.repeat(32)}`, asset],
      );
      await pool.query(
        `INSERT INTO venues (id, chain_id, token_address, kind, ref, source_id, effective_from_block, official)
         VALUES ($1, $2, $3, 'curve', $3, $4, 1, true)`,
        [venue, CHAIN, token, sourceId],
      );
      await pool.query(
        `INSERT INTO trades (chain_id, token_address, venue_id, block_number, block_hash, tx_hash, log_index, timestamp,
           side, token_amount_raw, quote_amount_raw, quote_asset_address, source_event, activity_kind, trader_address)
         VALUES ($1, $2, $3, $4, $5, $5, 0, $6, 'buy', '1000000000000000000', '1000000000000000000', $7, 'CurveBuy', 'user_trade', $2)`,
        [CHAIN, token, venue, oldTradeTs, `0x${'c2'.repeat(32)}`, oldTradeTs, asset],
      );
      const baseDeps = deps({
        fetchJson: async (url) => {
          requestedUrls.push(url);
          if (url.includes('interval=day&span=year')) {
            return { results: [{ historicals: [{ begins_at: new Date(oldBarBegin * 1000).toISOString(), close_price: '215.50' }] }] };
          }
          return { results: [{ historicals: [] }] };
        },
        symbolOf: async (address) => (address.toLowerCase() === asset ? 'AAPL' : null),
      });
      await syncStockReferenceFeeds(pool, CHAIN, baseDeps, new Date(NOW * 1000));
      expect(requestedUrls.some((u) => u.includes('interval=day&span=year'))).toBe(true);
      const valued = await valueTradeUsd(pool, CHAIN, asset, {
        timestamp: oldTradeTs, quoteAmountRaw: 10n ** 18n, quoteAssetDecimals: 18,
        blockNumber: BigInt(oldTradeTs), logIndex: 0,
      });
      expect(valued).toEqual({ status: 'priced', usdValue: '215.5' });
    } finally {
      await pool.query('DELETE FROM trades WHERE chain_id = $1 AND token_address = $2', [CHAIN, token]);
      await pool.query('DELETE FROM venues WHERE chain_id = $1 AND id = $2', [CHAIN, venue]);
      await pool.query('DELETE FROM launches WHERE chain_id = $1 AND token_address = $2', [CHAIN, token]);
      await pool.query('DELETE FROM sources WHERE id = $1', [sourceId]);
      await pool.query('DELETE FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2', [CHAIN, asset]);
      await pool.query('DELETE FROM quote_usd_feeds WHERE chain_id = $1 AND quote_asset_address = $2', [CHAIN, asset]);
    }
  });
});
