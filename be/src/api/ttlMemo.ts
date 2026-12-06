// Caches a promise per key for ttlMs. A rejected call (or a value failing `shouldCache`) is dropped so the next call retries.
// Entries are bounded to `maxEntries` with expired-entry sweep + FIFO eviction to prevent unbounded memory growth.
// `invalidate(match, minAgeMs)` drops matching entries computed at least `minAgeMs` ago, for when the data behind them is known to have changed.
export type TtlMemo<K, V, A> = ((key: K, arg?: A) => Promise<V>) & { invalidate: (match: (key: K) => boolean, minAgeMs?: number) => void };

export interface MemoOptions<V> {
  maxEntries?: number;
  shouldCache?: (value: V) => boolean;
}

const DEFAULT_MAX_ENTRIES = 4_096;

function evictOldest<K, E>(entries: Map<K, E>, maxEntries: number, isExpired: (entry: E) => boolean): void {
  if (entries.size < maxEntries) return;
  for (const [k, entry] of entries) {
    if (isExpired(entry)) entries.delete(k);
  }
  while (entries.size >= maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function ttlMemo<K, V, A = undefined>(
  fn: (key: K, arg: A) => Promise<V>, ttlMs: number, now: () => number = Date.now, options?: MemoOptions<V>,
): TtlMemo<K, V, A> {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const shouldCache = options?.shouldCache;
  const entries = new Map<K, { value: Promise<V>; expiresAt: number }>();
  const read = (key: K, arg?: A) => {
    const currentTime = now();
    const current = entries.get(key);
    if (current && current.expiresAt > currentTime) return current.value;
    evictOldest(entries, maxEntries, (entry) => entry.expiresAt <= currentTime);
    const value = fn(key, arg as A);
    entries.set(key, { value, expiresAt: currentTime + ttlMs });
    value.then(
      (resolved) => {
        if (shouldCache && !shouldCache(resolved) && entries.get(key)?.value === value) entries.delete(key);
      },
      () => { if (entries.get(key)?.value === value) entries.delete(key); },
    );
    return value;
  };
  const invalidate = (match: (key: K) => boolean, minAgeMs = 0) => {
    for (const [key, entry] of entries) if (match(key) && now() - (entry.expiresAt - ttlMs) >= minAgeMs) entries.delete(key);
  };
  return Object.assign(read, { invalidate });
}

/**
 * Like `ttlMemo`, but an entry older than `freshMs` (and younger than `staleMs`) is still returned immediately while one background refresh
 * replaces it; a failed refresh keeps serving the stale value until `staleMs` runs out. Past `staleMs`, or with no entry, the caller waits.
 * `invalidate(match, minAgeMs)` drops matching entries older than `minAgeMs` so the next caller waits for a recomputation: used when the
 * underlying data is known to have changed, and rate-limited by `minAgeMs` so a hot key is not recomputed on every change.
 */
export type SwrMemo<K, V, A> = ((key: K, arg?: A) => Promise<V>) & { invalidate: (match: (key: K) => boolean, minAgeMs?: number) => void };

export function swrMemo<K, V, A = undefined>(
  fn: (key: K, arg: A) => Promise<V>, freshMs: number, staleMs: number, now: () => number = Date.now, options?: MemoOptions<V>,
): SwrMemo<K, V, A> {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const shouldCache = options?.shouldCache;
  const entries = new Map<K, { value: Promise<V>; fetchedAt: number; refreshing: boolean }>();
  const read = (key: K, arg?: A) => {
    const currentTime = now();
    const current = entries.get(key);
    const age = current ? currentTime - current.fetchedAt : Number.POSITIVE_INFINITY;
    if (current && age < freshMs) return current.value;
    if (current && age < staleMs) {
      if (!current.refreshing) {
        current.refreshing = true;
        fn(key, arg as A).then(
          (value) => {
            if (shouldCache && !shouldCache(value)) {
              current.refreshing = false;
              return;
            }
            // A live event may invalidate this entry while its background read is in flight.
            // Replace it only if it is still the exact entry that started the refresh.
            if (entries.get(key) === current) entries.set(key, { value: Promise.resolve(value), fetchedAt: now(), refreshing: false });
          },
          () => { current.refreshing = false; },
        );
      }
      return current.value;
    }
    evictOldest(entries, maxEntries, (entry) => currentTime - entry.fetchedAt >= staleMs);
    const value = fn(key, arg as A);
    entries.set(key, { value, fetchedAt: currentTime, refreshing: false });
    value.then(
      (resolved) => {
        if (shouldCache && !shouldCache(resolved) && entries.get(key)?.value === value) entries.delete(key);
      },
      () => { if (entries.get(key)?.value === value) entries.delete(key); },
    );
    return value;
  };
  const invalidate = (match: (key: K) => boolean, minAgeMs = 0) => {
    for (const [key, entry] of entries) if (match(key) && now() - entry.fetchedAt >= minAgeMs) entries.delete(key);
  };
  return Object.assign(read, { invalidate });
}
