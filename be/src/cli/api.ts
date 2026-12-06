import { readApiConfig } from '../api/config.js';
import { ApiEventBus } from '../api/events.js';
import { listenForDatabaseEvents } from '../api/pgEvents.js';
import { createApiServer } from '../api/server.js';
import { createApiStore } from '../api/store.js';
import { startLiveLaunchStats } from '../api/liveLaunchStats.js';
import { createPoolApiStore } from '../api/poolStore.js';
import { createSearchStore } from '../api/searchStore.js';
import { createWalletStore } from '../api/walletStore.js';
import { createDatabase } from '../db/client.js';
import { DEFAULT_RANGE, rangeSpec } from '../charts/ranges.js';
import { createChainClientRegistry } from '../chains/clients.js';

const config = readApiConfig(process.env);
const { pool } = createDatabase(config.databaseUrl);
const events = new ApiEventBus();
const stopEvents = await listenForDatabaseEvents(pool, events);
const rpcClients = createChainClientRegistry(process.env);
const stopKeepWarm = rpcClients.startKeepWarm();
const data = createApiStore(pool, rpcClients.resolve, events);
const pools = createPoolApiStore(pool, rpcClients.resolve, undefined, events);
// Production runs this as its own process (`npm run -w be launch-stats:live`) so several API instances do not each recompute; the default keeps
// a single local API self-sufficient.
const stopLiveStats = process.env.LIVE_LAUNCH_STATS_IN_API === 'false' ? () => {} : startLiveLaunchStats(pool, rpcClients.resolve, events);
const app = await createApiServer({ feOrigin: config.feOrigin, data, pools, search: createSearchStore(pool, rpcClients.resolve), wallets: createWalletStore(pool), events });

try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`API listening on http://${config.host}:${config.port}`);
  // The first request after a start pays for every cold RPC read (token decimals, names, block times, supply); asking for the first page of
  // the two main lists now moves that cost off the first visitor. Failures are only logged: this is an optimization, not a dependency.
  void Promise.allSettled([data.listLaunches({ limit: 50 } as never), pools.listPools({ limit: 50 })]).then(async (results) => {
    const failed = results.filter((result) => result.status === 'rejected').length;
    app.log.info(failed === 0 ? 'Warmed the launch and pool lists' : `Warm-up finished with ${failed} failure(s)`);
    // A token page's first visit pays for its own cold RPC reads (about 3 s); the launches at the top of the list are the likely first visits.
    const first = results[0];
    if (first?.status !== 'fulfilled') return;
    const top = first.value.items.slice(0, 12);
    const defaultHistoryWindow = rangeSpec(DEFAULT_RANGE);
    for (let index = 0; index < top.length; index += 3) {
      await Promise.allSettled(top.slice(index, index + 3).flatMap((launch, offset) => [
        data.getLaunch(launch.chainId, launch.tokenAddress),
        pools.listPools({ chainId: launch.chainId, tokenAddress: launch.tokenAddress, excludeOfficial: true, limit: 50 }),
        ...(index + offset < 6 && data.listLaunchHistory
          ? [data.listLaunchHistory(launch.chainId, launch.tokenAddress, { intervalSeconds: defaultHistoryWindow.intervalSeconds, buckets: defaultHistoryWindow.buckets })]
          : []),
      ]));
    }
    app.log.info(`Warmed the detail, pools, and default chart history of ${top.length} launches`);
  });
} catch (error) {
  stopLiveStats();
  stopKeepWarm();
  await stopEvents();
  await pool.end();
  throw error;
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  stopLiveStats();
  stopKeepWarm();
  await app.close();
  await stopEvents();
  await pool.end();
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
