import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createDatabase } from '../db/client.js';
import { fastLaneRows, fastLaneState, poolTrades, trades } from '../db/schema.js';
import { advanceLaneBlock, readLaneBlock, recordFastRows, removeLaneTrade } from './store.js';
import { applyLivePoolEntries } from './poolStore.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://launchpad:launchpad_local@127.0.0.1:55432/launchpad_test';
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Integration tests require a database ending in _test');
const { db, pool } = createDatabase(databaseUrl);
const chainId = 996641; // a private chain id: no other test touches it
const source = 'fast-lane-store-test';
const token = '0x7b00000000000000000000000000000000000001';
const txHash = `0x${'7b'.repeat(32)}`;
const blockHash = `0x${'7c'.repeat(32)}`;
const generalPoolId = `0x${'55'.repeat(32)}`;
const quote = '0x8b00000000000000000000000000000000000001';

beforeAll(async () => {
  await pool.query(`INSERT INTO sources (id, chain_id, version, factory_address, start_block, scanned_to_block, confirmed_to_block, status)
    VALUES ($1, $2, 'v2', $3, 1, 1, 1, 'backfilling') ON CONFLICT DO NOTHING`, [source, chainId, token]);
  await pool.query(`INSERT INTO launches (chain_id, token_address, source_id, name, symbol, token_decimals, platform, protocol_version,
    factory_address, deployer_address, launch_block, launch_tx_hash, launch_log_index, quote_asset_address, quote_asset_symbol,
    quote_asset_decimals, lifecycle_status) VALUES ($1,$2,$3,'S','S',18,'pons','v2',$2,$2,1,$4,0,$2,'WETH',18,'trading') ON CONFLICT DO NOTHING`,
  [chainId, token, source, `0x${'7b'.repeat(32)}`]);
  await pool.query(`INSERT INTO venues (id, chain_id, token_address, kind, ref, source_id, effective_from_block, official)
    VALUES ('store-venue', $1, $2, 'curve', $2, $3, 1, true) ON CONFLICT DO NOTHING`, [chainId, token, source]);
  await pool.query(`INSERT INTO pool_catalog (chain_id,protocol,pool_id,currency0,currency1,fee,tick_spacing,hooks,
    block_number,block_hash,tx_hash,log_index,verified)
    VALUES ($1,'uniswap_v4',$2,$3,$4,3000,60,$3,1,$5,$6,0,true) ON CONFLICT DO NOTHING`,
  [chainId, generalPoolId, token, quote, blockHash, txHash]);
});
afterAll(async () => {
  await pool.query('DELETE FROM pool_trades WHERE chain_id=$1 AND pool_id=$2', [chainId, generalPoolId]);
  await pool.query('DELETE FROM pool_candle_dirty_buckets WHERE chain_id=$1', [chainId]);
  await pool.query('DELETE FROM pool_catalog WHERE chain_id=$1 AND pool_id=$2', [chainId, generalPoolId]);
  await db.delete(fastLaneRows).where(eq(fastLaneRows.chainId, chainId));
  await db.delete(fastLaneState).where(eq(fastLaneState.chainId, chainId));
  await db.delete(trades).where(eq(trades.chainId, chainId));
  await pool.query('DELETE FROM candle_dirty_buckets WHERE chain_id = $1', [chainId]);
  await pool.query('DELETE FROM launch_volume24h_jobs WHERE chain_id = $1', [chainId]);
  await pool.query('DELETE FROM launch_curve_reserves WHERE chain_id = $1', [chainId]);
  await pool.query('DELETE FROM venues WHERE source_id = $1', [source]);
  await pool.query('DELETE FROM launches WHERE source_id = $1', [source]);
  await pool.query('DELETE FROM sources WHERE id = $1', [source]);
  await pool.end();
});

describe('fast pool lane', () => {
  it('writes a general V4 pool swap once before the Envio pool worker runs', async () => {
    const entry = { stream: 'v4-swap' as const, raw: { id: 'pool-live', poolId: generalPoolId, amount0: '-1', amount1: '2',
      sqrtPriceX96: (2n ** 96n).toString(), sender: token, fee: 3000, txFrom: token,
      blockNumber: '902', blockHash, txHash, logIndex: 5, timestamp: 1_700_000_000 } };
    const first = await applyLivePoolEntries(db, chainId, [entry]);
    const second = await applyLivePoolEntries(db, chainId, [entry]);
    expect(first).toEqual([{ accepted: true, inserted: true }]);
    expect(second).toEqual([{ accepted: true, inserted: false }]);
    expect(await db.select().from(poolTrades).where(and(eq(poolTrades.chainId, chainId), eq(poolTrades.poolId, generalPoolId)))).toHaveLength(1);
  });
});

describe('lane state', () => {
  it('starts empty, stores the highest block and never moves backwards', async () => {
    expect(await readLaneBlock(db, chainId)).toBeNull();
    await advanceLaneBlock(db, chainId, 500n);
    await advanceLaneBlock(db, chainId, 400n);
    expect(await readLaneBlock(db, chainId)).toBe(500n);
    await advanceLaneBlock(db, chainId, 501n);
    expect(await readLaneBlock(db, chainId)).toBe(501n);
  });
});

describe('recordFastRows', () => {
  it('keeps the raw row by (chain, tx hash, log index) and ignores a repeat', async () => {
    const entry = { stream: 'v2-curve' as const, raw: { id: 'x', txHash, logIndex: 3, blockNumber: '900', curveAddress: token } };
    await recordFastRows(db, chainId, [entry, entry]);
    const rows = await db.select().from(fastLaneRows).where(eq(fastLaneRows.chainId, chainId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ txHash, logIndex: 3, stream: 'v2-curve', blockNumber: 900n });
    expect(rows[0]!.raw).toMatchObject({ curveAddress: token });
  });
});

describe('removeLaneTrade', () => {
  async function insertTrade(hash: string): Promise<void> {
    await db.insert(trades).values({
      chainId, tokenAddress: token, venueId: 'store-venue', blockNumber: 901n, blockHash, txHash: hash, logIndex: 4, timestamp: 1_700_000_000,
      side: 'buy', tokenAmountRaw: '1', quoteAmountRaw: '2', quoteAssetAddress: token, sourceEvent: 'CurveBuy', activityKind: 'user_trade',
      priceNumeratorRaw: null, priceDenominatorRaw: null, traderAddress: token,
    });
  }
  it('deletes the trade only when the block hash matches, drops its bookkeeping and bumps the launch volume job', async () => {
    const hash = `0x${'7d'.repeat(32)}`;
    await insertTrade(hash);
    await recordFastRows(db, chainId, [{ stream: 'v2-curve', raw: { txHash: hash, logIndex: 4, blockNumber: '901' } }]);
    expect(await removeLaneTrade(db, chainId, { txHash: hash, logIndex: 4, blockHash: `0x${'00'.repeat(32)}` })).toBe(false); // a different block: not ours to remove
    expect(await db.select().from(trades).where(and(eq(trades.chainId, chainId), eq(trades.txHash, hash)))).toHaveLength(1);
    expect(await removeLaneTrade(db, chainId, { txHash: hash.toUpperCase().replace('0X', '0x'), logIndex: 4, blockHash: blockHash.toUpperCase().replace('0X', '0x') })).toBe(true);
    expect(await db.select().from(trades).where(and(eq(trades.chainId, chainId), eq(trades.txHash, hash)))).toHaveLength(0);
    expect(await db.select().from(fastLaneRows).where(and(eq(fastLaneRows.chainId, chainId), eq(fastLaneRows.txHash, hash)))).toHaveLength(0);
    const job = await pool.query('SELECT revision FROM launch_volume24h_jobs WHERE chain_id = $1 AND token_address = $2', [chainId, token]);
    expect(job.rows[0]?.revision).toBeGreaterThanOrEqual(1);
  });
  it('drops the launch curve reserve checkpoint when it deletes a curve trade, like repair does', async () => {
    const hash = `0x${'7e'.repeat(32)}`;
    await insertTrade(hash);
    await pool.query(`INSERT INTO launch_curve_reserves (chain_id, token_address, quote_reserve_raw, token_reserve_raw, last_block_number, last_log_index, updated_at)
      VALUES ($1, $2, 1, 1, 901, 4, now()) ON CONFLICT (chain_id, token_address) DO NOTHING`, [chainId, token]);
    expect(await removeLaneTrade(db, chainId, { txHash: hash, logIndex: 4, blockHash })).toBe(true);
    expect((await pool.query('SELECT 1 FROM launch_curve_reserves WHERE chain_id = $1 AND token_address = $2', [chainId, token])).rows).toHaveLength(0);
  });
});
