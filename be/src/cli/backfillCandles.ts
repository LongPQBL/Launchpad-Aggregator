import { Pool } from 'pg';
import type { Address, Hash } from 'viem';
import type { Trade } from '../domain/types.js';
import { mapWithConcurrency } from '../indexer/concurrency.js';
import { buildOfficialCandles } from '../market/aggregate.js';
import { CANDLE_INTERVALS } from '../market/candleCache.js';
import { parseRawBigInt } from '../market/price.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const rawConcurrency = Number(process.env.CANDLE_BACKFILL_CONCURRENCY ?? 6);
const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.min(12, Math.trunc(rawConcurrency))) : 6;
const pool = new Pool({ connectionString: databaseUrl, max: concurrency + 2 });

const MAX_DEADLOCK_RETRIES = 4;
function isPgDeadlock(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (record.code === '40P01') return true;
  if (record.cause && typeof record.cause === 'object' && (record.cause as { code?: unknown }).code === '40P01') return true;
  return false;
}

type Row = Record<string, unknown>;

function asTrade(row: Row): Trade {
  return {
    chainId: Number(row.chain_id), tokenAddress: String(row.token_address) as Address,
    venueId: String(row.venue_id), blockNumber: BigInt(String(row.block_number)),
    blockHash: String(row.block_hash) as Hash, txHash: String(row.tx_hash) as Hash,
    logIndex: Number(row.log_index), timestamp: Number(row.timestamp), side: String(row.side) as Trade['side'],
    tokenAmountRaw: BigInt(String(row.token_amount_raw)), quoteAmountRaw: BigInt(String(row.quote_amount_raw)),
    quoteAssetAddress: String(row.quote_asset_address) as Address, sourceEvent: String(row.source_event),
    activityKind: String(row.activity_kind) as Trade['activityKind'],
    priceNumeratorRaw: row.price_numerator_raw === null ? null : parseRawBigInt(row.price_numerator_raw),
    priceDenominatorRaw: row.price_denominator_raw === null ? null : parseRawBigInt(row.price_denominator_raw),
    traderAddress: String(row.trader_address) as Address,
  };
}

const INSERT_CHUNK = 500;

async function backfillOneLaunchOnce(chainId: number, tokenAddress: string, quoteAssetAddress: string): Promise<number> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    // Delete BEFORE reading trades inside the same transaction so any live trade committed prior to
    // DELETE is included in SELECT trades, and any live trade committed afterwards still queues a
    // dirty bucket that candles:worker will apply cleanly after COMMIT (zero silent live-trade loss).
    await client.query('DELETE FROM candles WHERE chain_id = $1 AND token_address = $2', [chainId, tokenAddress]);
    await client.query('DELETE FROM candle_unpriced_buckets WHERE chain_id = $1 AND token_address = $2', [chainId, tokenAddress]);

    const result = await client.query(
      `SELECT t.*
       FROM trades t
       JOIN venues v ON v.id = t.venue_id AND v.official = true
       WHERE t.chain_id = $1 AND t.token_address = $2
       ORDER BY t.block_number ASC, t.log_index ASC`,
      [chainId, tokenAddress],
    );
    const rows = result.rows as Row[];
    if (rows.length === 0) {
      await client.query('COMMIT');
      return 0;
    }
    const trades = rows.map(asTrade);
    const lastTrade = trades[trades.length - 1]!;
    const venueIds = new Set(trades.map((t) => t.venueId));
    const market = {
      chainId,
      tokenAddress: tokenAddress as Address,
      quoteAssetAddress: quoteAssetAddress as Address,
      venueIds,
      complete: true,
    };

    // Compute all 6 intervals in memory from the launch's single ordered trade read.
    const allCandles = CANDLE_INTERVALS.flatMap((intervalSeconds) =>
      buildOfficialCandles(trades, intervalSeconds, market),
    );
    const unpricedMinutes = new Set<number>();
    for (const t of trades) {
      if (t.priceNumeratorRaw === null || t.priceDenominatorRaw === null) {
        unpricedMinutes.add(Math.floor(t.timestamp / 60) * 60);
      }
    }

    for (let i = 0; i < allCandles.length; i += INSERT_CHUNK) {
      const slice = allCandles.slice(i, i + INSERT_CHUNK);
      const params: unknown[] = [];
      const placeholders = slice.map((c) => {
        const s = params.length;
        params.push(c.chainId, c.tokenAddress, c.intervalSeconds, c.bucketStart, c.open, c.high, c.low, c.close, c.quoteVolumeRaw.toString());
        return `($${s + 1},$${s + 2},$${s + 3},$${s + 4},$${s + 5},$${s + 6},$${s + 7},$${s + 8},$${s + 9})`;
      }).join(',');
      await client.query(
        `INSERT INTO candles (chain_id, token_address, interval_seconds, bucket_start, open, high, low, close, quote_volume_raw)
         VALUES ${placeholders}
         ON CONFLICT (chain_id, token_address, interval_seconds, bucket_start) DO UPDATE SET
           open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close, quote_volume_raw = EXCLUDED.quote_volume_raw`,
        params,
      );
    }
    const unpricedArr = [...unpricedMinutes];
    for (let i = 0; i < unpricedArr.length; i += INSERT_CHUNK) {
      const slice = unpricedArr.slice(i, i + INSERT_CHUNK);
      const params: unknown[] = [];
      const placeholders = slice.map((bucketStart) => {
        const s = params.length;
        params.push(chainId, tokenAddress, bucketStart);
        return `($${s + 1}::int,$${s + 2}::text,$${s + 3}::int)`;
      }).join(',');
      await client.query(
        `INSERT INTO candle_unpriced_buckets (chain_id, token_address, bucket_start)
         VALUES ${placeholders} ON CONFLICT DO NOTHING`,
        params,
      );
    }
    // Re-enqueue any trades that landed concurrently while JS computed the intervals so live candles are never dropped.
    await client.query(
      `INSERT INTO candle_dirty_buckets (chain_id, token_address, bucket_start)
       SELECT DISTINCT t.chain_id, t.token_address, floor(t.timestamp / 60.0)::int * 60
       FROM trades t
       JOIN venues v ON v.id = t.venue_id AND v.official = true
       WHERE t.chain_id = $1 AND t.token_address = $2
         AND (t.block_number, t.log_index) > ($3::bigint, $4::int)
       ON CONFLICT DO NOTHING`,
      [chainId, tokenAddress, lastTrade.blockNumber.toString(), lastTrade.logIndex],
    );
    await client.query('COMMIT');
    return allCandles.length;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      releaseError = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function backfillOneLaunch(chainId: number, tokenAddress: string, quoteAssetAddress: string): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await backfillOneLaunchOnce(chainId, tokenAddress, quoteAssetAddress);
    } catch (error) {
      if (!isPgDeadlock(error) || attempt >= MAX_DEADLOCK_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt + Math.floor(Math.random() * 50)));
    }
  }
}

try {
  const started = Date.now();
  await pool.query(`INSERT INTO candle_cache_state (id, backfill_complete)
    VALUES (1, false) ON CONFLICT (id) DO UPDATE SET backfill_complete = false`);
  const launches = (await pool.query<{ chain_id: number; token_address: string; quote_asset_address: string }>(
    `SELECT l.chain_id, l.token_address, l.quote_asset_address
     FROM launches l
     WHERE EXISTS (
       SELECT 1 FROM trades t JOIN venues v ON v.id = t.venue_id AND v.official = true
       WHERE t.chain_id = l.chain_id AND t.token_address = l.token_address
     )
     ORDER BY l.chain_id, l.launch_block ASC, l.token_address ASC`,
  )).rows;
  console.log(`Backfilling official candles for ${launches.length} traded launches (concurrency=${concurrency})...`);
  let done = 0;
  let totalCandles = 0;
  await mapWithConcurrency(launches, concurrency, async (row) => {
    const count = await backfillOneLaunch(Number(row.chain_id), String(row.token_address), String(row.quote_asset_address));
    totalCandles += count;
    done += 1;
    if (done % 1000 === 0 || done === launches.length) {
      console.log(`[${Math.round((Date.now() - started) / 1000)}s] candles: ${done}/${launches.length} launches (${totalCandles} candle rows)`);
    }
  });
  await pool.query('UPDATE candle_cache_state SET backfill_complete = true WHERE id = 1');
  const refreshed = await pool.query(
    `UPDATE launch_stats SET refresh_requested_at = COALESCE(refresh_requested_at, now())
     WHERE (stats->>'week52High') IS NULL OR (stats->>'week52Low') IS NULL OR (stats->>'week52HighUsd') IS NULL`,
  );
  console.log(`Candle cache backfill complete (${totalCandles} rows in ${Math.round((Date.now() - started) / 1000)}s; requested stats refresh for ${refreshed.rowCount ?? 0} launches); API may read persisted candles.`);
} finally {
  await pool.end();
}
