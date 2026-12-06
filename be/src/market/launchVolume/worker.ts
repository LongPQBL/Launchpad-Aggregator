import type { Pool } from 'pg';
import { readSafeHead } from '../../coverage/launchCoverageSql.js';
import { calculateLaunchVolume } from './calculate.js';
import { claimVolumeJobs, publishVolumeScoreWithChange, releaseVolumeClaim, scheduleLaunchVolumeExpiry } from './store.js';

const RETRY_DELAY_MS = 30_000;

export interface WorkerReport { claimed: number; published: number; superseded: number; failed: number }

export async function refreshDueLaunchVolumes(
  pool: Pool, now: Date, limit: number, readHead: () => Promise<bigint | null> = () => readSafeHead(pool),
): Promise<WorkerReport> {
  const report: WorkerReport = { claimed: 0, published: 0, superseded: 0, failed: 0 };
  // Read the head before claiming so a failing head read never leaves leases behind.
  const headBlock = await readHead();
  const claims = await claimVolumeJobs(pool, now, limit);
  report.claimed = claims.length;
  if (claims.length === 0) return report;

  const windowEnd = Math.floor(now.getTime() / 1000);
  const published: { chainId: number; tokenAddress: string }[] = [];
  for (const claim of claims) {
    try {
      const score = await calculateLaunchVolume(pool, claim.key, windowEnd, headBlock);
      if (score.completenessReason === 'incomplete_coverage') {
        await releaseVolumeClaim(pool, claim, new Date(now.getTime() + RETRY_DELAY_MS), 'coverage incomplete; retaining last published score');
        continue;
      }
      const outcome = await publishVolumeScoreWithChange(pool, claim, score);
      if (outcome.published) {
        report.published += 1;
        // Skip noisy SSE notifications when a scheduled rolloff/sweep recomputed the exact same score.
        if (outcome.changed) published.push(claim.key);
        if (score.nextExpiryAt) await scheduleLaunchVolumeExpiry(pool, claim.key, score.nextExpiryAt);
      } else {
        report.superseded += 1;
      }
    } catch (error) {
      report.failed += 1;
      await releaseVolumeClaim(pool, claim, new Date(now.getTime() + RETRY_DELAY_MS), error instanceof Error ? error.message : String(error));
    }
  }
  await announceVolumeChanges(pool, published);
  return report;
}

// A published score changes what the launch list shows. The worker is its own process, so it tells the API (which pushes it to browsers)
// through the same Postgres channel the sync uses, after the score is committed.
async function announceVolumeChanges(pool: Pool, keys: readonly { chainId: number; tokenAddress: string }[]): Promise<void> {
  for (const key of keys) {
    const payload = JSON.stringify({ type: 'launch.changed', chainId: key.chainId, tokenAddress: key.tokenAddress.toLowerCase() });
    try { await pool.query('SELECT pg_notify($1, $2)', ['launchpad_events', payload]); } catch { /* the browser's periodic refresh still catches up */ }
  }
}

// Catches work the event path can miss: an expiry whose scheduled job was lost, and an
// 'updating' row whose invalidation job was lost in a crash. Existing pending jobs keep their claim.
export async function sweepLaunchVolumes(pool: Pool, now: Date): Promise<number> {
  // ORDER BY (chain_id, token_address) ensures consistent B-tree lock acquisition order with
  // invalidateLaunchVolume and prevents Postgres 40P01 deadlocks under live traffic.
  const result = await pool.query(`
    INSERT INTO launch_volume24h_jobs (chain_id, token_address, revision, due_at)
    SELECT s.chain_id, s.token_address, 1, $1::timestamptz FROM launch_volume24h_usd s
    WHERE (s.next_expiry_at IS NOT NULL AND s.next_expiry_at <= $1::timestamptz) OR s.completeness_reason = 'updating'
    ORDER BY s.chain_id, s.token_address
    ON CONFLICT (chain_id, token_address) DO UPDATE SET
      due_at = LEAST(launch_volume24h_jobs.due_at, EXCLUDED.due_at),
      updated_at = now()`, [now]);
  return result.rowCount ?? 0;
}
