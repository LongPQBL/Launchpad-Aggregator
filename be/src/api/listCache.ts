import type { ApiEventBus } from './events.js';
import type { ApiDeps } from './server.js';

type Data = ApiDeps['data'];

const MAX_ENTRIES = 64;
const TRANSACTIONS_TTL_MS = 2_000;

/**
 * Many browsers refetch the same first page right after one announced change. Sharing one computation among
 * concurrent callers keeps that herd off the database, while dropping cached entries immediately when a
 * matching SSE event commits so event-triggered refetches never see stale pre-event rows.
 */
export function withLaunchListCache(data: Data, events?: ApiEventBus, ttlMs = 1_000, now: () => number = Date.now): Data {
  // Without an event bus nothing would ever invalidate an entry early, so there is no cache at all.
  if (!events) return data;
  const entries = new Map<string, { at: number; value: ReturnType<Data['listLaunches']> }>();
  events.subscribe((event) => {
    if (event.type !== 'launch.changed' && event.type !== 'coverage.changed') return;
    entries.clear();
  });
  // A token's page shows its newest transactions and every open browser refetches them on each trade; the busiest tokens take seconds to compute (their
  // pools' swaps are merged in), so the first page is shared for a couple of seconds — EXCEPT when a fresh trade/pool event arrives for that token,
  // in which case its cached entry is dropped immediately so SSE-triggered refetches never see stale pre-trade rows. Paged requests are not cached.
  const transactionEntries = new Map<string, { at: number; chainId: number; tokenAddress: string; value: ReturnType<Data['listTransactions']> }>();
  events.subscribe((event) => {
    if ((event.type === 'trade.created' || event.type === 'launch.changed') && event.tokenAddress) {
      const token = event.tokenAddress.toLowerCase();
      for (const [key, entry] of transactionEntries) {
        if (entry.chainId === event.chainId && entry.tokenAddress === token) transactionEntries.delete(key);
      }
    } else if (event.type === 'pool.changed' && event.poolTokens?.length) {
      const tokens = new Set(event.poolTokens.map((t) => t.toLowerCase()));
      for (const [key, entry] of transactionEntries) {
        if (entry.chainId === event.chainId && tokens.has(entry.tokenAddress)) transactionEntries.delete(key);
      }
    } else if (event.type === 'coverage.changed') {
      for (const [key, entry] of transactionEntries) {
        if (entry.chainId === event.chainId) transactionEntries.delete(key);
      }
    }
  });
  // Global transactions first page is shared briefly among concurrent callers and invalidated immediately
  // on any new trade/pool swap so SSE-triggered refetches always read the freshly committed trade.
  type GlobalTxFn = NonNullable<Data['listAllTransactions']>;
  const globalTransactionEntries = new Map<string, { at: number; value: ReturnType<GlobalTxFn> }>();
  events.subscribe((event) => {
    if (event.type !== 'trade.created' && event.type !== 'launch.changed' && event.type !== 'pool.changed' && event.type !== 'coverage.changed') return;
    globalTransactionEntries.clear();
  });
  const listAllTransactionsFn = data.listAllTransactions;
  return {
    ...data,
    ...(listAllTransactionsFn ? {
      listAllTransactions(query: Parameters<GlobalTxFn>[0]) {
        if (query.cursor) return listAllTransactionsFn(query);
        const key = JSON.stringify(query);
        const hit = globalTransactionEntries.get(key);
        if (hit && now() - hit.at < TRANSACTIONS_TTL_MS) return hit.value;
        const value = listAllTransactionsFn(query);
        if (globalTransactionEntries.size >= MAX_ENTRIES) globalTransactionEntries.delete(globalTransactionEntries.keys().next().value as string);
        globalTransactionEntries.set(key, { at: now(), value });
        value.catch(() => { if (globalTransactionEntries.get(key)?.value === value) globalTransactionEntries.delete(key); });
        return value;
      },
    } : {}),
    listTransactions(chainId, tokenAddress, query) {
      if (query.cursor) return data.listTransactions(chainId, tokenAddress, query);
      const normalizedToken = tokenAddress.toLowerCase();
      const key = JSON.stringify([chainId, normalizedToken, query]);
      const hit = transactionEntries.get(key);
      if (hit && now() - hit.at < TRANSACTIONS_TTL_MS) return hit.value;
      const value = data.listTransactions(chainId, tokenAddress, query);
      if (transactionEntries.size >= MAX_ENTRIES) transactionEntries.delete(transactionEntries.keys().next().value as string);
      transactionEntries.set(key, { at: now(), chainId, tokenAddress: normalizedToken, value });
      value.catch(() => { if (transactionEntries.get(key)?.value === value) transactionEntries.delete(key); });
      return value;
    },
    listLaunches(query) {
      if (query.cursor || query.search) return data.listLaunches(query);
      const key = JSON.stringify(query);
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const value = data.listLaunches(query);
      if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
      entries.set(key, { at: now(), value });
      value.catch(() => { if (entries.get(key)?.value === value) entries.delete(key); });
      return value;
    },
  };
}
