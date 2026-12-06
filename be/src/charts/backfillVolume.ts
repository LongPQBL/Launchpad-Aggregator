import type { Pool, PoolClient } from 'pg';
import { mapWithConcurrency } from '../indexer/concurrency.js';
import { markRollupBackfilled, type RollupName } from './rollupState.js';
import { rebuildUsdCandles } from './usdCandleRollup.js';
import { rebuildLaunchVolume, rebuildPoolVolume } from './volumeRollup.js';

const MINUTES_PER_TRANSACTION = 500;
const BLOCKS_PER_BATCH = 200;

async function readCursor(pool: Pool, name: string): Promise<number> {
  const result = await pool.query('SELECT completed_through FROM chart_rollup_state WHERE name = $1', [name]);
  return result.rows[0] ? Number(result.rows[0].completed_through) : -1;
}

async function writeCursor(pool: Pool, name: string, value: number): Promise<void> {
  await pool.query(`INSERT INTO chart_rollup_state (name, completed_through) VALUES ($1, $2)
    ON CONFLICT (name) DO UPDATE SET completed_through = EXCLUDED.completed_through`, [name, value]);
}

const MAX_DEADLOCK_RETRIES = 4;

function isPgDeadlockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; cause?: unknown };
  return e.code === '40P01' || (Boolean(e.cause) && typeof e.cause === 'object' && (e.cause as { code?: unknown }).code === '40P01');
}

async function inTransaction(pool: Pool, work: (client: import('pg').PoolClient) => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const client = await pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      await work(client);
      await client.query('COMMIT');
      return;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        releaseError = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
      }
      if (!isPgDeadlockError(error) || attempt >= MAX_DEADLOCK_RETRIES) {
        throw error;
      }
    } finally {
      client.release(releaseError);
    }
    await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt + Math.floor(Math.random() * 50)));
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Rebuilds every launch's official volume buckets from its trades, a few blocks' worth of launches at a time.
 * The cursor is the last fully processed launch block, so a stopped run resumes where it left off; every rebuild
 * is idempotent (and safe next to the live worker), so repeating work is harmless.
 */
export async function backfillLaunchVolume(pool: Pool, log: (message: string) => void = () => {}, concurrency = 4): Promise<number> {
  return backfillLaunches(pool, 'launch_volume', rebuildLaunchVolume, log, concurrency);
}

/** Same loop for the launch-wide USD candles, with its own cursor so it can run after (or beside) the volume pass. */
export async function backfillUsdCandles(pool: Pool, log: (message: string) => void = () => {}, concurrency = 4): Promise<number> {
  return backfillLaunches(pool, 'launch_usd_candles', rebuildUsdCandles, log, concurrency);
}

/** Rebuilds one launch's buckets for every minute it traded in. */
export async function rebuildLaunchHistory(pool: Pool, chainId: number, tokenAddress: string, rebuild: LaunchRebuild): Promise<void> {
  const minutes = (await pool.query(`SELECT DISTINCT (t.timestamp / 60) * 60 AS bucket_start FROM trades t
    JOIN venues v ON v.id = t.venue_id AND v.official = true WHERE t.chain_id = $1 AND t.token_address = $2 ORDER BY 1`,
  [chainId, tokenAddress])).rows.map((row) => Number(row.bucket_start));
  for (const slice of chunks(minutes, MINUTES_PER_TRANSACTION)) {
    await inTransaction(pool, (client) => rebuild(client, slice.map((bucketStart) => ({ chainId, tokenAddress, bucketStart }))));
  }
}

type LaunchRebuild = (client: PoolClient, minutes: readonly { chainId: number; tokenAddress: string; bucketStart: number }[]) => Promise<void>;

async function backfillLaunches(pool: Pool, name: Extract<RollupName, 'launch_volume' | 'launch_usd_candles'>, rebuild: LaunchRebuild,
  log: (message: string) => void, concurrency = 4): Promise<number> {
  let cursor = await readCursor(pool, name);
  let launches = 0;
  const workers = Math.max(1, concurrency);
  for (;;) {
    const blocks = await pool.query('SELECT DISTINCT launch_block FROM launches WHERE launch_block > $1 ORDER BY launch_block LIMIT $2', [cursor, BLOCKS_PER_BATCH]);
    if (blocks.rows.length === 0) break;
    const upper = Number(blocks.rows.at(-1)!.launch_block);
    const batch = await pool.query(
      `SELECT l.chain_id, l.token_address FROM launches l
       WHERE l.launch_block > $1 AND l.launch_block <= $2
         AND EXISTS (SELECT 1 FROM trades t WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address)`,
      [cursor, upper],
    );
    await mapWithConcurrency(batch.rows, workers, async (launch) => {
      await rebuildLaunchHistory(pool, Number(launch.chain_id), String(launch.token_address), rebuild);
      launches += 1;
    });
    cursor = upper;
    await writeCursor(pool, name, cursor);
    log(`${name}: through launch block ${cursor} (${launches} launches)`);
  }
  await markRollupBackfilled(pool, name);
  return launches;
}

/** Same for pools, ordered by the block the pool was created in. */
export async function backfillPoolVolume(pool: Pool, log: (message: string) => void = () => {}, concurrency = 4): Promise<number> {
  const name = 'pool_volume';
  let cursor = await readCursor(pool, name);
  let pools = 0;
  const workers = Math.max(1, concurrency);
  for (;;) {
    const blocks = await pool.query('SELECT DISTINCT block_number FROM pool_catalog WHERE verified = true AND block_number > $1 ORDER BY block_number LIMIT $2', [cursor, BLOCKS_PER_BATCH]);
    if (blocks.rows.length === 0) break;
    const upper = Number(blocks.rows.at(-1)!.block_number);
    const batch = await pool.query(
      `SELECT c.chain_id, c.protocol, c.pool_id FROM pool_catalog c
       WHERE c.verified = true AND c.block_number > $1 AND c.block_number <= $2
         AND EXISTS (SELECT 1 FROM pool_trades pt WHERE pt.chain_id = c.chain_id AND pt.protocol = c.protocol AND pt.pool_id = c.pool_id)`,
      [cursor, upper],
    );
    await mapWithConcurrency(batch.rows, workers, async (row) => {
      await rebuildPoolHistory(pool, row);
      pools += 1;
    });
    cursor = upper;
    await writeCursor(pool, name, cursor);
    log(`pool volume: through pool block ${cursor} (${pools} pools)`);
  }
  await markRollupBackfilled(pool, 'pool_volume');
  return pools;
}

async function rebuildPoolHistory(pool: Pool, row: { chain_id: unknown; protocol: unknown; pool_id: unknown }): Promise<void> {
  const minutes = (await pool.query(`SELECT DISTINCT (timestamp / 60) * 60 AS bucket_start FROM pool_trades
    WHERE chain_id = $1 AND protocol = $2 AND pool_id = $3 ORDER BY 1`, [row.chain_id, row.protocol, row.pool_id])).rows.map((r) => Number(r.bucket_start));
  for (const slice of chunks(minutes, MINUTES_PER_TRANSACTION)) {
    await inTransaction(pool, (client) => rebuildPoolVolume(client, slice.map((bucketStart) => ({
      chainId: Number(row.chain_id), protocol: String(row.protocol), poolId: String(row.pool_id), bucketStart }))));
  }
}

/**
 * Rebuilds only what still has unpriced trades: the launches with an unpriced volume or USD-candle bucket and the pools with an unpriced volume bucket.
 * This is the follow-up to backfilling old oracle rounds (the live re-queue only covers the last 48 h). The work is split over `concurrency` parallel
 * rebuilds (each launch / pool is independent and idempotent). A launch whose trades predate any oracle round stays unpriced and is simply visited again by a later run.
 */
export async function rebuildUnpriced(pool: Pool, options: { concurrency?: number; log?: (message: string) => void } = {}): Promise<{ launches: number; pools: number }> {
  const log = options.log ?? (() => {});
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const launches = (await pool.query(`SELECT chain_id, token_address FROM launch_volume_buckets WHERE unpriced_count > 0
    UNION SELECT chain_id, token_address FROM launch_usd_candle_buckets WHERE unpriced_count > 0`)).rows;
  const pools = (await pool.query(`SELECT DISTINCT chain_id, protocol, pool_id FROM pool_volume_buckets WHERE unpriced0 > 0 OR unpriced1 > 0`)).rows;
  log(`${launches.length} launches and ${pools.length} pools with unpriced buckets`);
  let done = 0;
  const run = async <T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> => {
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (let index = next++; index < items.length; index = next++) {
        await work(items[index]!);
        done += 1;
        if (done % 200 === 0) log(`rebuilt ${done} of ${launches.length + pools.length}`);
      }
    }));
  };
  await run(launches, async (row) => {
    await rebuildLaunchHistory(pool, Number(row.chain_id), String(row.token_address), rebuildLaunchVolume);
    await rebuildLaunchHistory(pool, Number(row.chain_id), String(row.token_address), rebuildUsdCandles);
  });
  await run(pools, (row) => rebuildPoolHistory(pool, row));
  return { launches: launches.length, pools: pools.length };
}
