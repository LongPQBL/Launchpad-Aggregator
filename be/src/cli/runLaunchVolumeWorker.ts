import { Pool } from 'pg';
import { ApiEventBus } from '../api/events.js';
import { listenForDatabaseEvents } from '../api/pgEvents.js';
import { refreshDueLaunchVolumes, sweepLaunchVolumes } from '../market/launchVolume/worker.js';
import { recordVolumeWorkerHeartbeat } from '../market/launchVolume/state.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');
const pool = new Pool({ connectionString: databaseUrl, max: 3, keepAlive: true });
pool.on('error', (error) => { console.error('Launch volume worker pool error:', error); });
const batchSize = Number(process.env.LAUNCH_VOLUME_BATCH_SIZE ?? 50);
const idleMs = Math.max(50, Number(process.env.LAUNCH_VOLUME_IDLE_MS ?? 100));
const sweepEveryMs = 60_000;
let stopping = false;
let lastSweepAt = 0;
let wakePending = false;
let wakeSleep: (() => void) | null = null;
const wake = () => {
  if (wakeSleep) { const fn = wakeSleep; wakeSleep = null; fn(); }
  else wakePending = true;
};
const sleepUntilWake = (ms: number) => new Promise<void>((resolve) => {
  if (stopping || wakePending) { wakePending = false; resolve(); return; }
  const timer = setTimeout(() => { wakeSleep = null; resolve(); }, ms);
  wakeSleep = () => { clearTimeout(timer); resolve(); };
});
const bus = new ApiEventBus();
bus.subscribe((event) => { if (event.type === 'trade.created') wake(); });
const stopListening = await listenForDatabaseEvents(pool, bus).catch((error) => {
  console.error('Launch volume LISTEN setup failed; using timer polling:', error);
  return async () => {};
});
process.on('SIGINT', () => { stopping = true; wake(); });
process.on('SIGTERM', () => { stopping = true; wake(); });

try {
  while (!stopping) {
    const now = new Date();
    try {
      await recordVolumeWorkerHeartbeat(pool, now);
      if (now.getTime() - lastSweepAt >= sweepEveryMs) {
        await sweepLaunchVolumes(pool, now);
        lastSweepAt = now.getTime();
      }
      const report = await refreshDueLaunchVolumes(pool, now, batchSize);
      if (report.claimed > 0) continue;
    } catch (error) {
      console.error('Launch volume refresh failed; retrying:', error);
    }
    await sleepUntilWake(idleMs);
  }
} finally {
  await stopListening();
  await pool.end();
}
