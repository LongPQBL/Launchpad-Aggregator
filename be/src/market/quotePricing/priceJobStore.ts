import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export interface PriceJob {
  id: string; jobType: 'feed_resolution' | 'round_backfill'; quoteAssetAddress: string | null;
  feedAddress: string | null; rangeStart: number | null; rangeEnd: number | null; attempts: number; leaseId: string;
}

export async function enqueueFeedResolutionJob(pool: Pool, chainId: number, quoteAssetAddress: string): Promise<void> {
  await pool.query(
    `INSERT INTO price_jobs (id, chain_id, job_type, quote_asset_address)
     VALUES ($1, $2, 'feed_resolution', $3)
     ON CONFLICT (chain_id, job_type, coalesce(quote_asset_address, ''), coalesce(feed_address, ''), coalesce(range_start, -1), coalesce(range_end, -1)) DO NOTHING`,
    [randomUUID(), chainId, quoteAssetAddress.toLowerCase()],
  );
}

export async function enqueueRoundBackfillJob(pool: Pool, chainId: number, feedAddress: string, rangeStart: number, rangeEnd: number): Promise<void> {
  await pool.query(
    `INSERT INTO price_jobs (id, chain_id, job_type, feed_address, range_start, range_end)
     VALUES ($1, $2, 'round_backfill', $3, $4, $5)
     ON CONFLICT (chain_id, job_type, coalesce(quote_asset_address, ''), coalesce(feed_address, ''), coalesce(range_start, -1), coalesce(range_end, -1)) DO NOTHING`,
    [randomUUID(), chainId, feedAddress.toLowerCase(), rangeStart, rangeEnd],
  );
}

// `chainId` scopes the claim to jobs for one chain: a worker holds one chain's RPC client, so it must never lease
// (and then fail or mis-answer) another chain's jobs.
export async function claimDuePriceJobs(pool: Pool, now: Date, limit: number, leaseMs: number, chainId?: number): Promise<PriceJob[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const due = await client.query(
      `SELECT id, job_type, quote_asset_address, feed_address, range_start, range_end, attempts FROM price_jobs
       WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
         AND (lease_until IS NULL OR lease_until <= $1)
         AND ($3::integer IS NULL OR chain_id = $3)
       ORDER BY CASE WHEN job_type = 'round_backfill' THEN 0 ELSE 1 END,
                CASE WHEN job_type = 'round_backfill' THEN COALESCE(range_end, 0) ELSE 0 END DESC,
                created_at ASC
       LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [now, limit, chainId ?? null],
    );
    const claims: PriceJob[] = [];
    for (const row of due.rows as Record<string, unknown>[]) {
      const leaseId = randomUUID();
      await client.query('UPDATE price_jobs SET lease_id = $1, lease_until = $2 WHERE id = $3',
        [leaseId, new Date(now.getTime() + leaseMs), row.id]);
      claims.push({
        id: String(row.id), jobType: row.job_type as PriceJob['jobType'],
        quoteAssetAddress: row.quote_asset_address === null ? null : String(row.quote_asset_address),
        feedAddress: row.feed_address === null ? null : String(row.feed_address),
        rangeStart: row.range_start === null ? null : Number(row.range_start),
        rangeEnd: row.range_end === null ? null : Number(row.range_end),
        attempts: Number(row.attempts), leaseId,
      });
    }
    await client.query('COMMIT');
    return claims;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const REJECTED_RETRY_MS = 24 * 60 * 60 * 1000;

// Distinguishes "no fresher round exists because backfill hasn't run yet" (pending — will resolve
// once the job completes) from "backfill already ran across this exact window and still found
// nothing fresher" (unavailable — re-running the same job would find the same answer forever).
// Used by tradeValuation.ts to stop reporting a genuinely stale/missing round as `pending` forever
// (final review, Important 6).
export async function hasCompletedRoundBackfillCovering(pool: Pool, chainId: number, feedAddress: string, windowStart: number, windowEnd: number): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM price_jobs WHERE chain_id = $1 AND job_type = 'round_backfill' AND feed_address = $2
       AND status = 'done' AND range_start <= $3 AND range_end >= $4 LIMIT 1`,
    [chainId, feedAddress.toLowerCase(), windowStart, windowEnd],
  );
  return result.rows.length > 0;
}

const COVERAGE_BATCH_CHUNK = 2_000;

/** Batch check of whether a completed round_backfill job covers each timestamp for a feed (chunked SQL queries). */
export async function findCompletedRoundBackfillCoverageBatch(
  pool: Pool, chainId: number, feedAddress: string, timestamps: readonly number[],
): Promise<boolean[]> {
  if (timestamps.length === 0) return [];
  const unique = [...new Set(timestamps)];
  const byTs = new Map<number, boolean>();
  const feed = feedAddress.toLowerCase();
  for (let i = 0; i < unique.length; i += COVERAGE_BATCH_CHUNK) {
    const chunk = unique.slice(i, i + COVERAGE_BATCH_CHUNK);
    const result = await pool.query(
      `SELECT t.ts, EXISTS (
         SELECT 1 FROM price_jobs j
         WHERE j.chain_id = $1 AND j.job_type = 'round_backfill' AND j.feed_address = $2
           AND j.status = 'done' AND j.range_start <= t.ts AND j.range_end >= t.ts
       ) AS covered
       FROM unnest($3::bigint[]) AS t(ts)`,
      [chainId, feed, chunk],
    );
    for (const row of result.rows as { ts: string | number; covered: boolean }[]) {
      byTs.set(Number(row.ts), Boolean(row.covered));
    }
  }
  return timestamps.map((ts) => byTs.get(ts) ?? false);
}

function nextPriceJobRetryAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + Math.min(60 * 2 ** Math.min(attempts, 6), 3600) * 1000);
}

export async function finishPriceJob(
  pool: Pool, job: PriceJob, outcome: { ok: true } | { ok: false; errorKind: 'transport' | 'unknown' | 'rejected'; error: string }, now: Date,
): Promise<boolean> {
  if (outcome.ok) {
    const result = await pool.query(`UPDATE price_jobs SET status = 'done', lease_id = NULL, lease_until = NULL WHERE id = $1 AND lease_id = $2`,
      [job.id, job.leaseId]);
    return result.rowCount === 1;
  }
  if (outcome.errorKind === 'rejected') {
    // Stays 'pending' (not permanently 'failed') so the live Robinhood asset/Chainlink feed
    // directories get another look once they might plausibly have changed — a flat, infrequent
    // interval (not exponential backoff; this isn't a transport failure), matching the spec's
    // "retry when the source directories refresh" while still never re-verifying every tick,
    // which is what the Review Focus actually warns against ("never fabricate a match").
    const result = await pool.query(
      `UPDATE price_jobs SET status = 'pending', last_error = $1, next_attempt_at = $2, lease_id = NULL, lease_until = NULL WHERE id = $3 AND lease_id = $4`,
      [outcome.error, new Date(now.getTime() + REJECTED_RETRY_MS), job.id, job.leaseId]);
    return result.rowCount === 1;
  }
  const attempts = job.attempts + 1;
  const result = await pool.query(
    `UPDATE price_jobs SET attempts = $1, last_error = $2, next_attempt_at = $3, lease_id = NULL, lease_until = NULL WHERE id = $4 AND lease_id = $5`,
    [attempts, outcome.error, nextPriceJobRetryAt(now, attempts), job.id, job.leaseId]);
  return result.rowCount === 1;
}
