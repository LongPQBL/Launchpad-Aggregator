import type { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { redirtyVolumeForPriceChange } from '../../charts/volumeRollup.js';
import { invalidateForPriceChange } from '../launchVolume/oracleInvalidation.js';

export interface PriceRound {
  roundId: bigint; answerRaw: bigint; decimals: number; startedAt: number; updatedAt: number;
  blockNumber: bigint; logIndex: number;
}

function isPgDeadlockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; cause?: unknown };
  if (e.code === '40P01') return true;
  if (e.cause && typeof e.cause === 'object' && (e.cause as { code?: unknown }).code === '40P01') return true;
  return false;
}

const MAX_DEADLOCK_RETRIES = 4;

export async function upsertPriceRounds(pool: Pool, chainId: number, feedAddress: string, rounds: readonly PriceRound[]): Promise<number> {
  if (rounds.length === 0) return 0;
  // Canonical ascending roundId order prevents opposite-order lock deadlocks across concurrent workers.
  const ordered = [...rounds].sort((a, b) => (a.roundId < b.roundId ? -1 : a.roundId > b.roundId ? 1 : 0));
  for (let attempt = 0; ; attempt += 1) {
    const client = await pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const feed = feedAddress.toLowerCase();
      let inserted = 0;
      let fromBlock: bigint | null = null;
      let toBlock: bigint | null = null;
      let minUpdatedAt: number | null = null;
      let maxUpdatedAt: number | null = null;
      for (const round of ordered) {
        const result = await client.query(
          `INSERT INTO quote_usd_price_rounds (chain_id, feed_address, round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (chain_id, feed_address, round_id) DO NOTHING`,
          [chainId, feed, round.roundId.toString(), round.answerRaw.toString(), round.decimals,
            round.startedAt, round.updatedAt, round.blockNumber.toString(), round.logIndex],
        );
        const added = result.rowCount ?? 0;
        inserted += added;
        if (added > 0) {
          if (fromBlock === null || round.blockNumber < fromBlock) fromBlock = round.blockNumber;
          if (toBlock === null || round.blockNumber > toBlock) toBlock = round.blockNumber;
          if (minUpdatedAt === null || round.updatedAt < minUpdatedAt) minUpdatedAt = round.updatedAt;
          if (maxUpdatedAt === null || round.updatedAt > maxUpdatedAt) maxUpdatedAt = round.updatedAt;
        }
      }
      if (fromBlock !== null && toBlock !== null) {
        const mapped = await client.query(
          'SELECT quote_asset_address FROM quote_usd_feeds WHERE chain_id = $1 AND feed_address = $2 ORDER BY quote_asset_address ASC',
          [chainId, feed],
        );
        const executor = drizzle(client);
        for (const row of mapped.rows) {
          await invalidateForPriceChange(executor, { chainId, quoteAssetAddress: row.quote_asset_address, feedAddress: feed, fromBlock, toBlock });
          await redirtyVolumeForPriceChange(client, {
            chainId, quoteAssetAddress: row.quote_asset_address, fromBlock,
            minUpdatedAt: minUpdatedAt ?? undefined, maxUpdatedAt: maxUpdatedAt ?? undefined,
          });
        }
      }
      await client.query('COMMIT');
      return inserted;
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
      // Release the pooled connection BEFORE retry sleep (and destroy it if ROLLBACK failed).
      client.release(releaseError);
    }
    await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt + Math.floor(Math.random() * 50)));
  }
}

export async function findRoundAtOrBefore(pool: Pool, chainId: number, feedAddress: string, blockNumber: bigint, logIndex: number): Promise<PriceRound | null> {
  const result = await pool.query(
    `SELECT round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2 AND (block_number, log_index) <= ($3, $4)
     ORDER BY block_number DESC, log_index DESC LIMIT 1`,
    [chainId, feedAddress.toLowerCase(), blockNumber.toString(), logIndex],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    roundId: BigInt(String(row.round_id)), answerRaw: BigInt(String(row.answer_raw)), decimals: Number(row.decimals),
    startedAt: Number(row.started_at), updatedAt: Number(row.updated_at),
    blockNumber: BigInt(String(row.block_number)), logIndex: Number(row.log_index),
  };
}

const BATCH_ROUND_CHUNK = 2_000;

/**
 * Batch lookup of the latest oracle round at or before each `(blockNumber, logIndex)` position
 * in a single LATERAL SQL query per chunk, eliminating N+1 per-trade DB round trips.
 */
export async function findRoundsAtOrBeforeBatch(
  pool: Pool, chainId: number, feedAddress: string,
  positions: readonly { blockNumber: bigint; logIndex: number }[],
): Promise<(PriceRound | null)[]> {
  if (positions.length === 0) return [];
  const feed = feedAddress.toLowerCase();
  const results = new Array<PriceRound | null>(positions.length).fill(null);
  for (let offset = 0; offset < positions.length; offset += BATCH_ROUND_CHUNK) {
    const chunk = positions.slice(offset, offset + BATCH_ROUND_CHUNK);
    const indexes = chunk.map((_, idx) => offset + idx);
    const blocks = chunk.map((pos) => pos.blockNumber.toString());
    const logIndexes = chunk.map((pos) => pos.logIndex);
    const queried = await pool.query(
      `SELECT p.idx, r.round_id, r.answer_raw, r.decimals, r.started_at, r.updated_at, r.block_number, r.log_index
       FROM unnest($3::int[], $4::bigint[], $5::int[]) AS p(idx, block_number, log_index)
       LEFT JOIN LATERAL (
         SELECT round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index
         FROM quote_usd_price_rounds
         WHERE chain_id = $1 AND feed_address = $2 AND (block_number, log_index) <= (p.block_number, p.log_index)
         ORDER BY block_number DESC, log_index DESC LIMIT 1
       ) r ON true`,
      [chainId, feed, indexes, blocks, logIndexes],
    );
    for (const row of queried.rows as Record<string, unknown>[]) {
      if (row.round_id === null || row.round_id === undefined) continue;
      results[Number(row.idx)] = {
        roundId: BigInt(String(row.round_id)), answerRaw: BigInt(String(row.answer_raw)), decimals: Number(row.decimals),
        startedAt: Number(row.started_at), updatedAt: Number(row.updated_at),
        blockNumber: BigInt(String(row.block_number)), logIndex: Number(row.log_index),
      };
    }
  }
  return results;
}

export async function findLatestRound(pool: Pool, chainId: number, feedAddress: string): Promise<PriceRound | null> {
  const result = await pool.query(
    `SELECT round_id, answer_raw, decimals, started_at, updated_at, block_number, log_index FROM quote_usd_price_rounds
     WHERE chain_id = $1 AND feed_address = $2 ORDER BY block_number DESC, log_index DESC LIMIT 1`,
    [chainId, feedAddress.toLowerCase()],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    roundId: BigInt(String(row.round_id)), answerRaw: BigInt(String(row.answer_raw)), decimals: Number(row.decimals),
    startedAt: Number(row.started_at), updatedAt: Number(row.updated_at),
    blockNumber: BigInt(String(row.block_number)), logIndex: Number(row.log_index),
  };
}
