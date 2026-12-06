import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { repriceNullPricedV4TradesFromPoolTrades } from './repriceV4Trades.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://launchpad:launchpad_local@127.0.0.1:55432/launchpad_test';
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Integration tests require a database ending in _test');
const pool = new Pool({ connectionString: databaseUrl });

const CHAIN = 900_077;
const SOURCE = 'test-reprice-v4-source';
const QUOTE = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'; // USDG (6 decimals), < TOKEN
const TOKEN = '0x94641b97010608c3827fb058074889f19868ff33'; // 18 decimals, currency1
const POOL_ID = '0x338fce553e60c8b0acccde1956bc378586ef6f2935339ebae5804d429d461e44';
const VENUE_ID = `${CHAIN}:v4_pool:${POOL_ID}`;
const TX_HASH = '0xbb6494bb35a918794e9267861bb16ae9f6054bed826a8f99d22c1b0f858891f7';

async function clean() {
  await pool.query('DELETE FROM trades WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM pool_trades WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM candle_dirty_buckets WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM pool_candle_dirty_buckets WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM pool_catalog WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM launch_stats WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM venues WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM launches WHERE chain_id = $1', [CHAIN]);
  await pool.query('DELETE FROM sources WHERE id = $1', [SOURCE]);
}

beforeEach(clean);
afterAll(async () => { await clean(); await pool.end(); });

describe('repriceNullPricedV4TradesFromPoolTrades', () => {
  it('reprices NULL-priced V4 launch trades from pool_trades.sqrt_price_x96 with exact BigInt decimals parity', async () => {
    const sqrtPriceX96 = (2n ** 96n) * 2n; // token1/token0 = 4 => currency0/currency1 = 1/4 before decimal scale
    await pool.query(
      `INSERT INTO sources (id, chain_id, version, factory_address, start_block, scanned_to_block, confirmed_to_block, status)
       VALUES ($1, $2, 'v2', '0x0000000000000000000000000000000000000001', 1, 100, 100, 'caught_up')`,
      [SOURCE, CHAIN],
    );
    await pool.query(
      `INSERT INTO launches (chain_id, token_address, source_id, name, symbol, token_decimals, platform, protocol_version,
         factory_address, deployer_address, launch_block, launch_tx_hash, launch_log_index, quote_asset_address, quote_asset_symbol,
         quote_asset_decimals, lifecycle_status)
       VALUES ($1, $2, $3, 'Vrax', 'VRAX', 18, 'pons', 'v2',
         '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002',
         10, '0xlaunch', 0, $4, 'USDG', 6, 'graduated')`,
      [CHAIN, TOKEN, SOURCE, QUOTE],
    );
    await pool.query(
      `INSERT INTO venues (id, chain_id, token_address, kind, ref, source_id, effective_from_block, official)
       VALUES ($1, $2, $3, 'v4_pool', $4, $5, 10, true)`,
      [VENUE_ID, CHAIN, TOKEN, POOL_ID, SOURCE],
    );
    await pool.query(
      `INSERT INTO pool_catalog (chain_id, protocol, pool_id, currency0, currency1, fee, tick_spacing, hooks, block_number, block_hash, tx_hash, log_index, verified)
       VALUES ($1, 'uniswap_v4', $2, $3, $4, 3000, 60, '0x0000000000000000000000000000000000000000', 10, '0xblk', '0xinit', 0, true)`,
      [CHAIN, POOL_ID, QUOTE, TOKEN],
    );
    await pool.query(
      `INSERT INTO pool_trades (chain_id, tx_hash, log_index, protocol, pool_id, block_number, block_hash, timestamp,
         amount0_raw, amount1_raw, sqrt_price_x96, trader_address, sender_address, fee)
       VALUES ($1, $2, 3, 'uniswap_v4', $3, 50, '0xblk50', 1796120000, 1000000, -1000000000000000000, $4, '0xtrader', '0xsender', 3000)`,
      [CHAIN, TX_HASH, POOL_ID, sqrtPriceX96.toString()],
    );
    await pool.query(
      `INSERT INTO trades (chain_id, token_address, venue_id, block_number, block_hash, tx_hash, log_index, timestamp,
         side, token_amount_raw, quote_amount_raw, quote_asset_address, source_event, price_numerator_raw, price_denominator_raw, activity_kind)
       VALUES ($1, $2, $3, 50, '0xblk50', $4, 3, 1796120000, 'sell', 1000000000000000000, 1000000, $5, 'Swap', NULL, NULL, 'user_trade')`,
      [CHAIN, TOKEN, VENUE_ID, TX_HASH, QUOTE],
    );

    const first = await repriceNullPricedV4TradesFromPoolTrades(pool, CHAIN);
    expect(first.updatedTrades).toBe(1);

    const row = (await pool.query(
      'SELECT price_numerator_raw, price_denominator_raw FROM trades WHERE chain_id = $1 AND tx_hash = $2 AND log_index = 3',
      [CHAIN, TX_HASH],
    )).rows[0];
    const q192 = 2n ** 192n;
    const sqrtSquared = sqrtPriceX96 * sqrtPriceX96;
    // TOKEN is currency1, so quote/token = (q192 / sqrtSquared) * (10^18 / 10^6)
    expect(BigInt(row.price_numerator_raw)).toBe(q192 * 10n ** 18n);
    expect(BigInt(row.price_denominator_raw)).toBe(sqrtSquared * 10n ** 6n);

    // Idempotent on second run
    const second = await repriceNullPricedV4TradesFromPoolTrades(pool, CHAIN);
    expect(second.updatedTrades).toBe(0);
  });
});
