import type { Pool } from 'pg';
import type { CursorPosition } from './incrementalCursor.js';
import type { CanonicalEventKey, RawPage, ReadRawPageInput } from './incrementalPage.js';

/** Envio Cloud Hasura caps any single root query at 1,000 rows regardless of requested limit. */
export const ENVIO_GRAPHQL_MAX_PAGE_SIZE = 1_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 5;
const DEFAULT_MIN_REQUEST_INTERVAL_MS = 150;
const MAX_ADAPTIVE_INTERVAL_MS = 500;
const PAGE_CACHE_TTL_MS = 5_000;
const MAX_PAGE_CACHE_ENTRIES = 128;
const MICRO_BATCH_WINDOW_MS = 8;
const MAX_MICRO_BATCH_ALIASES = 20;
const IDS_CHUNK = 500;
const TX_HASH_CHUNK = 250;

/** Explicit allowlist of Envio raw GraphQL entities and their exact selected fields (prevents query injection). */
const ENTITY_FIELDS: Readonly<Record<string, string>> = {
  RawLaunch: 'id chainId tokenAddress deployerAddress pairTokenAddress poolAddress factoryAddress blockNumber blockHash txHash logIndex',
  RawSwap: 'id chainId poolAddress txFrom amount0 amount1 sqrtPriceX96 blockNumber blockHash txHash logIndex timestamp',
  RawLaunchV2: 'id chainId tokenAddress curveAddress deployerAddress pairTokenAddress blockNumber blockHash txHash logIndex',
  RawLaunchV3: 'id chainId tokenAddress deployerAddress pairTokenAddress factoryAddress hookAddress launchConfigId positionId startTick blockNumber blockHash txHash logIndex',
  RawV3PoolRegistered: 'id chainId poolId tokenAddress quoteTokenAddress creatorAddress hookAddress blockNumber blockHash txHash logIndex',
  RawCurveTrade: 'id chainId curveAddress side tokenAmountRaw quoteAmountRaw feeRaw taxRaw txFrom blockNumber blockHash txHash logIndex timestamp',
  RawCurveBuyback: 'id chainId curveAddress quoteSpentRaw tokensLockedRaw txFrom blockNumber blockHash txHash logIndex timestamp',
  RawLifecycleTransition: 'id chainId tokenAddress phase kind blockNumber blockHash txHash logIndex',
  RawV4Initialize: 'id chainId poolId currency0 currency1 fee tickSpacing hooks sqrtPriceX96 tick blockNumber blockHash txHash logIndex',
  RawV4Swap: 'id chainId poolId sender txFrom amount0 amount1 sqrtPriceX96 liquidity tick fee blockNumber blockHash txHash logIndex timestamp',
  RawV3PoolCreated: 'id chainId factoryAddress poolAddress token0 token1 fee tickSpacing blockNumber blockHash txHash logIndex',
  RawV3Swap: 'id chainId poolAddress txFrom sender amount0 amount1 sqrtPriceX96 fee blockNumber blockHash txHash logIndex timestamp',
  RawV2PairCreated: 'id chainId factoryAddress pairAddress token0 token1 blockNumber blockHash txHash logIndex',
  RawV2Swap: 'id chainId pairAddress txFrom sender amount0In amount1In amount0Out amount1Out blockNumber blockHash txHash logIndex timestamp',
  RawV2Sync: 'id chainId pairAddress reserve0 reserve1 blockNumber blockHash txHash logIndex',
};

export type EnvioLookupField = 'poolAddress' | 'curveAddress' | 'tokenAddress' | 'poolId' | 'pairAddress';

const ALLOWED_LOOKUP_FIELDS = new Set<string>(['poolAddress', 'curveAddress', 'tokenAddress', 'poolId', 'pairAddress']);
const FIELD_LOOKUP_CHUNK = 250;

export function assertSafeLookupField(field: string): asserts field is EnvioLookupField {
  if (!ALLOWED_LOOKUP_FIELDS.has(field)) {
    throw new Error(`Unsupported Envio lookup field: ${field}`);
  }
}

const SAFE_ENDPOINT_PATTERN = /^https:\/\/|^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i;

export function resolveEnvioEntityName(tableName: string): string {
  // Accept both Postgres table identifiers (`envio."RawLaunch"`) and bare GraphQL entity names (`RawLaunch`).
  const stripped = tableName.includes('.') ? tableName.split('.').pop()! : tableName;
  const entity = stripped.replaceAll('"', '');
  if (!Object.prototype.hasOwnProperty.call(ENTITY_FIELDS, entity)) {
    throw new Error(`Unsupported Envio GraphQL entity for table: ${tableName}`);
  }
  return entity;
}

export interface EnvioGraphqlPageCache {
  readonly entries: Map<string, { expiresAt: number; promise: Promise<RawPage> }>;
  generation: number;
}

export function createEnvioGraphqlPageCache(): EnvioGraphqlPageCache {
  return { entries: new Map(), generation: 0 };
}

export interface EnvioGraphqlClientOptions {
  endpoint: string;
  token?: string;
  timeoutMs?: number;
  maxPageSize?: number;
  minRequestIntervalMs?: number;
  enablePageCache?: boolean;
  /** Optional shared pageCache so isolated micro-batch queues (e.g. tail & history) still reuse freshly fetched pages with 0 extra WAN calls. */
  pageCache?: EnvioGraphqlPageCache;
  fetchImpl?: typeof fetch;
}

export interface EnvioGraphqlV2SyncPoint {
  logIndex: number;
  reserve0: bigint;
  reserve1: bigint;
}

export interface EnvioBatchPageRequest extends ReadRawPageInput {
  key: string;
}

interface EnvioMetaRow {
  chainId: number;
  progressBlock: number | string | null;
  sourceBlock: number | string | null;
  isReady?: boolean;
}

export interface EnvioGraphqlRateLimiter {
  pace(): Promise<void>;
  onRateLimited(retryAfterSeconds: number | null, attempt: number): number;
  onSuccess(): void;
}

export function createEnvioGraphqlRateLimiter(baseMinRequestIntervalMs: number): EnvioGraphqlRateLimiter {
  let currentIntervalMs = baseMinRequestIntervalMs;
  let cleanStreak = 0;
  let nextSlotAt = 0;
  let pacingGate: Promise<void> = Promise.resolve();
  return {
    async pace(): Promise<void> {
      if (currentIntervalMs <= 0) return;
      const prev = pacingGate;
      let release!: () => void;
      pacingGate = new Promise<void>((resolve) => { release = resolve; });
      await prev;
      try {
        const wait = nextSlotAt - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        nextSlotAt = Date.now() + currentIntervalMs;
      } finally {
        release();
      }
    },
    onRateLimited(retryAfterSeconds: number | null, attempt: number): number {
      if (baseMinRequestIntervalMs > 0) {
        cleanStreak = 0;
        currentIntervalMs = Math.min(MAX_ADAPTIVE_INTERVAL_MS, currentIntervalMs + 50);
      }
      const baseDelayMs = retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(retryAfterSeconds * 1_000, 15_000)
        : Math.min(15_000, 1_000 * 2 ** attempt);
      const delayMs = baseDelayMs + Math.floor(Math.random() * Math.min(500, baseDelayMs * 0.25));
      nextSlotAt = Math.max(nextSlotAt, Date.now() + delayMs);
      return delayMs;
    },
    onSuccess(): void {
      if (currentIntervalMs > baseMinRequestIntervalMs) {
        cleanStreak += 1;
        if (cleanStreak >= 12) {
          cleanStreak = 0;
          currentIntervalMs = Math.max(baseMinRequestIntervalMs, currentIntervalMs - 10);
        }
      }
    },
  };
}

function requireArrayField<T>(data: Record<string, unknown>, key: string): T[] {
  const value = data[key];
  if (!Array.isArray(value)) {
    throw new Error(`Envio GraphQL response missing array for field "${key}"`);
  }
  return value as T[];
}

function isMissingSchemaFieldError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.startsWith('Envio GraphQL error:')) return false;
  return /not found in type|cannot query field|field .* not found|does not exist/i.test(message);
}

const ENVIO_GRAPHQL_BRAND = Symbol('EnvioGraphqlClient');

export class EnvioGraphqlClient {
  readonly [ENVIO_GRAPHQL_BRAND] = true;
  readonly endpoint: string;
  readonly maxPageSize: number;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly rateLimiter: EnvioGraphqlRateLimiter;
  private readonly fetchImpl: typeof fetch;
  // Short-TTL in-flight + result dedup cache so concurrent sync cycles requesting the exact same raw page
  // (e.g. `v4-swap` in incrementalSync, `swap` in syncV4Pools, or caught-up `history` right after `tail`)
  // share one WAN GraphQL fetch instead of repeating it.
  private readonly sharedPageCache: EnvioGraphqlPageCache;
  private get pageCache(): Map<string, { expiresAt: number; promise: Promise<RawPage> }> { return this.sharedPageCache.entries; }
  private get pageCacheGeneration(): number { return this.sharedPageCache.generation; }
  private set pageCacheGeneration(value: number) { this.sharedPageCache.generation = value; }
  private readonly enablePageCache: boolean;
  private pendingMicroBatch: {
    req: EnvioBatchPageRequest; entity: string; cacheKey: string;
    enqueuedGeneration: number; promise: Promise<RawPage>;
    resolve: (page: RawPage) => void; reject: (err: unknown) => void;
  }[] = [];
  private microBatchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: EnvioGraphqlClientOptions & { rateLimiter?: EnvioGraphqlRateLimiter }) {
    if (!SAFE_ENDPOINT_PATTERN.test(options.endpoint)) {
      throw new Error('ENVIO_GRAPHQL_URL must use https:// (or http://127.0.0.1 / http://localhost for local dev)');
    }
    this.endpoint = options.endpoint;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPageSize = Math.min(ENVIO_GRAPHQL_MAX_PAGE_SIZE, Math.max(1, options.maxPageSize ?? ENVIO_GRAPHQL_MAX_PAGE_SIZE));
    const baseMinRequestIntervalMs = options.minRequestIntervalMs ?? (options.fetchImpl ? 0 : DEFAULT_MIN_REQUEST_INTERVAL_MS);
    this.rateLimiter = options.rateLimiter ?? createEnvioGraphqlRateLimiter(baseMinRequestIntervalMs);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sharedPageCache = options.pageCache ?? createEnvioGraphqlPageCache();
    this.enablePageCache = options.enablePageCache ?? (options.pageCache !== undefined || !options.fetchImpl);
  }

  clearPageCache(): void {
    this.pageCacheGeneration += 1;
    this.pageCache.clear();
  }

  private async execute<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const body = JSON.stringify(variables ? { query, variables } : { query });
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        await this.rateLimiter.pace();
        const response = await this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
          void response.body?.cancel().catch(() => undefined);
          const retryAfterRaw = response.headers.get('retry-after');
          const retryAfter = retryAfterRaw !== null ? Number(retryAfterRaw) : null;
          const delayMs = response.status === 429
            ? this.rateLimiter.onRateLimited(retryAfter, attempt)
            : Math.min(15_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 250);
          if (response.status === 429) {
            console.warn(`[envio-graphql] HTTP 429 rate-limited (attempt ${attempt + 1}/${MAX_RETRIES}, retryAfter=${retryAfter ?? 'none'}s), backing off ${delayMs}ms`);
          }
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        if (!response.ok) {
          throw new Error(`Envio GraphQL HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
        }
        const payload = await response.json() as { data?: T; errors?: { message?: string }[] };
        if (payload.errors?.length) {
          throw new Error(`Envio GraphQL error: ${payload.errors.map((e) => e.message ?? 'unknown').join('; ')}`);
        }
        if (!payload.data) throw new Error('Envio GraphQL returned empty data');
        this.rateLimiter.onSuccess();
        return payload.data;
      } catch (error) {
        lastError = error;
        if (attempt >= MAX_RETRIES) break;
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith('Envio GraphQL error:') || /HTTP 4\d\d/.test(message)) break;
        const base = Math.min(5_000, 300 * 2 ** attempt);
        await new Promise((resolve) => setTimeout(resolve, base + Math.floor(Math.random() * base * 0.25)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async readProgress(chainId: number): Promise<{ processedBlock: bigint; headBlock: bigint; isReady: boolean }> {
    const data = await this.execute<{ _meta: EnvioMetaRow | EnvioMetaRow[] }>(
      'query EnvioProgress { _meta { chainId progressBlock sourceBlock isReady } }',
    );
    const list = Array.isArray(data._meta) ? data._meta : [data._meta];
    const row = list.find((item) => item && Number(item.chainId) === chainId);
    if (!row || row.progressBlock === null || row.progressBlock === undefined) {
      throw new Error(`Envio GraphQL chain progress is unavailable for chain ${chainId}`);
    }
    const processedBlock = BigInt(row.progressBlock);
    const headBlock = row.sourceBlock !== null && row.sourceBlock !== undefined ? BigInt(row.sourceBlock) : processedBlock;
    return { processedBlock, headBlock, isReady: row.isReady === true };
  }

  /**
   * Fetches `_meta` AND all supplied tail streams in ONE single GraphQL HTTP round-trip, then seeds
   * `pageCache` with strictly fence-bounded (`blockNumber <= progressBlock`) pages for any stream
   * that did not hit `limit` and is not ahead of `progressBlock`. Eliminates the extra `_meta -> wait -> data`
   * WAN round-trip on every new block while keeping fence/reorg invariants 100% identical.
   */
  async pollProgressAndPrefetchPages(
    chainId: number,
    requests: readonly Omit<EnvioBatchPageRequest, 'fence'>[],
  ): Promise<{ processedBlock: bigint; headBlock: bigint; isReady: boolean }> {
    if (!this.enablePageCache || requests.length === 0) return this.readProgress(chainId);
    const deduped: { req: Omit<EnvioBatchPageRequest, 'fence'>; entity: string }[] = [];
    const seen = new Set<string>();
    for (const req of requests) {
      if (!Number.isSafeInteger(req.limit) || req.limit < 1 || req.limit > this.maxPageSize) {
        throw new Error(`Invalid GraphQL raw page limit: ${req.limit} (max ${this.maxPageSize})`);
      }
      const entity = resolveEnvioEntityName(req.table);
      const dedupKey = `${entity}:${req.chainId}:${req.after.blockNumber}:${req.after.logIndex}:${req.after.rawId}:${req.limit}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      deduped.push({ req, entity });
      if (deduped.length >= MAX_MICRO_BATCH_ALIASES) break;
    }
    const varDecls: string[] = [];
    const selections: string[] = ['_meta { chainId progressBlock sourceBlock isReady }'];
    const variables: Record<string, unknown> = {};
    deduped.forEach(({ req, entity }, index) => {
      const fields = ENTITY_FIELDS[entity]!;
      const alias = `s${index}`;
      varDecls.push(
        `$${alias}_c: Int!`,
        `$${alias}_b: numeric!`,
        `$${alias}_l: Int!`,
        `$${alias}_i: String!`,
        `$${alias}_n: Int!`,
      );
      variables[`${alias}_c`] = req.chainId;
      variables[`${alias}_b`] = req.after.blockNumber.toString();
      variables[`${alias}_l`] = req.after.logIndex;
      variables[`${alias}_i`] = req.after.rawId;
      variables[`${alias}_n`] = req.limit;
      selections.push(
        `${alias}: ${entity}(`
        + `where: { chainId: { _eq: $${alias}_c }, blockNumber: { _gte: $${alias}_b }, _or: [`
        + `{ blockNumber: { _gt: $${alias}_b } }, `
        + `{ blockNumber: { _eq: $${alias}_b }, logIndex: { _gt: $${alias}_l } }, `
        + `{ blockNumber: { _eq: $${alias}_b }, logIndex: { _eq: $${alias}_l }, id: { _gt: $${alias}_i } }`
        + `] }, order_by: [{ blockNumber: asc }, { logIndex: asc }, { id: asc }], limit: $${alias}_n) { ${fields} }`,
      );
    });
    const generation = this.pageCacheGeneration;
    const query = `query EnvioPollAndPrefetch(${varDecls.join(', ')}) { ${selections.join(' ')} }`;
    const data = await this.execute<Record<string, unknown>>(query, variables);
    const metaRaw = data._meta as EnvioMetaRow | EnvioMetaRow[] | undefined;
    const list = Array.isArray(metaRaw) ? metaRaw : metaRaw ? [metaRaw] : [];
    const row = list.find((item) => item && Number(item.chainId) === chainId);
    if (!row || row.progressBlock === null || row.progressBlock === undefined) {
      throw new Error(`Envio GraphQL chain progress is unavailable for chain ${chainId}`);
    }
    const processedBlock = BigInt(row.progressBlock);
    const headBlock = row.sourceBlock !== null && row.sourceBlock !== undefined ? BigInt(row.sourceBlock) : processedBlock;
    if (this.pageCacheGeneration === generation) {
      const expiresAt = Date.now() + PAGE_CACHE_TTL_MS;
      deduped.forEach(({ req, entity }, index) => {
        if (req.after.blockNumber > processedBlock) return;
        const rawRows = requireArrayField<Record<string, unknown>>(data, `s${index}`);
        // If we hit `limit`, there could be more rows <= processedBlock or rows > processedBlock crowding the page:
        // skip caching so normal bounded paging reads the exact slice safely.
        if (rawRows.length >= req.limit) return;
        const boundedRows = rawRows.filter((r) => BigInt(String(r.blockNumber)) <= processedBlock);
        const last = boundedRows[boundedRows.length - 1];
        const page: RawPage = {
          rows: boundedRows,
          lastPosition: last ? { blockNumber: BigInt(String(last.blockNumber)), logIndex: Number(last.logIndex), rawId: String(last.id) } : null,
        };
        const cacheKey = JSON.stringify([entity, req.chainId, req.after.blockNumber.toString(), req.after.logIndex, req.after.rawId, processedBlock.toString(), req.limit]);
        this.putPageCache(cacheKey, expiresAt, Promise.resolve(page));
      });
    }
    return { processedBlock, headBlock, isReady: row.isReady === true };
  }

  private putPageCache(cacheKey: string, expiresAt: number, promise: Promise<RawPage>): void {
    const now = Date.now();
    if (this.pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
      for (const [k, v] of this.pageCache) if (v.expiresAt <= now) this.pageCache.delete(k);
      while (this.pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
        const oldest = this.pageCache.keys().next().value;
        if (oldest === undefined) break;
        this.pageCache.delete(oldest);
      }
    }
    this.pageCache.set(cacheKey, { expiresAt, promise });
  }

  async checkTablesPresent(): Promise<boolean> {
    try {
      const data = await this.execute<{ _meta: EnvioMetaRow | EnvioMetaRow[] }>('query EnvioPing { _meta { chainId progressBlock } }');
      const list = Array.isArray(data._meta) ? data._meta : [data._meta];
      return list.length > 0;
    } catch {
      return false;
    }
  }

  async checkAdditionalPoolTablesReady(): Promise<boolean> {
    try {
      await this.execute<{ RawV3PoolCreated: { id: string }[]; RawV2PairCreated: { id: string }[]; RawV2Sync: { id: string }[] }>(
        'query AdditionalPoolProbe { RawV3PoolCreated(limit: 1) { id } RawV2PairCreated(limit: 1) { id } RawV2Sync(limit: 1) { id } }',
      );
      return true;
    } catch (error) {
      if (isMissingSchemaFieldError(error)) return false;
      throw error;
    }
  }

  async checkPonsV3TablesReady(): Promise<boolean> {
    try {
      await this.execute<{ RawLaunchV3: { id: string }[] }>(
        'query PonsV3Probe { RawLaunchV3(limit: 1) { id } }',
      );
      return true;
    } catch (error) {
      if (isMissingSchemaFieldError(error)) return false;
      throw error;
    }
  }

  async readRawPage(input: ReadRawPageInput): Promise<RawPage> {
    const pages = await this.readRawPagesBatch([{ ...input, key: 'page' }]);
    return pages.get('page') ?? { rows: [], lastPosition: null };
  }

  private async executeRawPagesList(
    items: readonly {
      req: EnvioBatchPageRequest; entity: string; cacheKey: string;
      enqueuedGeneration: number; promise?: Promise<RawPage>;
      resolve?: (page: RawPage) => void; reject?: (err: unknown) => void;
    }[],
  ): Promise<Map<string, RawPage>> {
    const out = new Map<string, RawPage>();
    if (items.length === 0) return out;
    const varDecls: string[] = [];
    const selections: string[] = [];
    const variables: Record<string, unknown> = {};
    items.forEach(({ req, entity }, index) => {
      const fields = ENTITY_FIELDS[entity]!;
      const alias = `s${index}`;
      varDecls.push(
        `$${alias}_c: Int!`,
        `$${alias}_f: numeric!`,
        `$${alias}_b: numeric!`,
        `$${alias}_l: Int!`,
        `$${alias}_i: String!`,
        `$${alias}_n: Int!`,
      );
      variables[`${alias}_c`] = req.chainId;
      variables[`${alias}_f`] = req.fence.toString();
      variables[`${alias}_b`] = req.after.blockNumber.toString();
      variables[`${alias}_l`] = req.after.logIndex;
      variables[`${alias}_i`] = req.after.rawId;
      variables[`${alias}_n`] = req.limit;
      selections.push(
        `${alias}: ${entity}(`
        + `where: { chainId: { _eq: $${alias}_c }, blockNumber: { _gte: $${alias}_b, _lte: $${alias}_f }, _or: [`
        + `{ blockNumber: { _gt: $${alias}_b } }, `
        + `{ blockNumber: { _eq: $${alias}_b }, logIndex: { _gt: $${alias}_l } }, `
        + `{ blockNumber: { _eq: $${alias}_b }, logIndex: { _eq: $${alias}_l }, id: { _gt: $${alias}_i } }`
        + `] }, order_by: [{ blockNumber: asc }, { logIndex: asc }, { id: asc }], limit: $${alias}_n) { ${fields} }`,
      );
    });

    const query = `query EnvioPageBatch(${varDecls.join(', ')}) { ${selections.join(' ')} }`;
    try {
      const data = await this.execute<Record<string, unknown>>(query, variables);
      // Fail closed if ANY requested alias is missing or non-array so partial responses never advance watermarks.
      const parsedPages: RawPage[] = items.map((_item, index) => {
        const rows = requireArrayField<Record<string, unknown>>(data, `s${index}`);
        const last = rows[rows.length - 1];
        const lastPosition: CursorPosition | null = last
          ? { blockNumber: BigInt(String(last.blockNumber)), logIndex: Number(last.logIndex), rawId: String(last.id) }
          : null;
        return { rows, lastPosition };
      });
      items.forEach((item, index) => {
        const page = parsedPages[index]!;
        out.set(item.req.key, page);
        if (this.pageCacheGeneration !== item.enqueuedGeneration && item.promise && this.pageCache.get(item.cacheKey)?.promise === item.promise) {
          this.pageCache.delete(item.cacheKey);
        }
        item.resolve?.(page);
      });
      return out;
    } catch (error) {
      for (const item of items) {
        if (item.promise && this.pageCache.get(item.cacheKey)?.promise === item.promise) {
          this.pageCache.delete(item.cacheKey);
        }
        item.reject?.(error);
      }
      throw error;
    }
  }

  private flushMicroBatch(): void {
    if (this.microBatchTimer !== null) {
      clearTimeout(this.microBatchTimer);
      this.microBatchTimer = null;
    }
    const batch = this.pendingMicroBatch;
    this.pendingMicroBatch = [];
    if (batch.length === 0) return;
    for (let offset = 0; offset < batch.length; offset += MAX_MICRO_BATCH_ALIASES) {
      const slice = batch.slice(offset, offset + MAX_MICRO_BATCH_ALIASES);
      void this.executeRawPagesList(slice).catch(() => undefined);
    }
  }

  /**
   * Fetches multiple stream keyset pages in ONE single GraphQL HTTP round-trip so Hasura resolves
   * all streams in parallel on Envio Cloud instead of N serial WAN requests per tick.
   * When page caching is enabled, concurrent callers within the same client coalesce over an 8ms
   * micro-batch window into a single HTTP request, and identical requests share one in-flight promise.
   */
  async readRawPagesBatch(requests: readonly EnvioBatchPageRequest[]): Promise<Map<string, RawPage>> {
    const result = new Map<string, RawPage>();
    if (requests.length === 0) return result;
    // Pre-validate every request before mutating pageCache or pendingMicroBatch so a mid-batch
    // validation throw can never leave earlier requests stranded as never-settled promises.
    const validated = requests.map((req) => {
      if (!Number.isSafeInteger(req.limit) || req.limit < 1 || req.limit > this.maxPageSize) {
        throw new Error(`Invalid GraphQL raw page limit: ${req.limit} (max ${this.maxPageSize})`);
      }
      const entity = resolveEnvioEntityName(req.table);
      const cacheKey = JSON.stringify([entity, req.chainId, req.after.blockNumber.toString(), req.after.logIndex, req.after.rawId, req.fence.toString(), req.limit]);
      return { req, entity, cacheKey };
    });

    const now = Date.now();
    const generation = this.pageCacheGeneration;
    const pendingPromises = new Map<string, Promise<RawPage>>();
    const directToFetch: { req: EnvioBatchPageRequest; entity: string; cacheKey: string; enqueuedGeneration: number }[] = [];

    for (const { req, entity, cacheKey } of validated) {
      if (this.enablePageCache) {
        const hit = this.pageCache.get(cacheKey);
        if (hit && hit.expiresAt > now) {
          pendingPromises.set(req.key, hit.promise);
          continue;
        }
        if (hit) this.pageCache.delete(cacheKey);
        let resolveFn!: (page: RawPage) => void;
        let rejectFn!: (err: unknown) => void;
        const promise = new Promise<RawPage>((resolve, reject) => {
          resolveFn = resolve;
          rejectFn = reject;
        });
        promise.catch(() => undefined);
        if (this.pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
          for (const [k, v] of this.pageCache) if (v.expiresAt <= now) this.pageCache.delete(k);
          while (this.pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
            const oldest = this.pageCache.keys().next().value;
            if (oldest === undefined) break;
            this.pageCache.delete(oldest);
          }
        }
        this.pageCache.set(cacheKey, { expiresAt: now + PAGE_CACHE_TTL_MS, promise });
        pendingPromises.set(req.key, promise);
        this.pendingMicroBatch.push({ req, entity, cacheKey, enqueuedGeneration: generation, promise, resolve: resolveFn, reject: rejectFn });
      } else {
        directToFetch.push({ req, entity, cacheKey, enqueuedGeneration: generation });
      }
    }

    if (this.enablePageCache && this.pendingMicroBatch.length > 0) {
      if (this.pendingMicroBatch.length >= MAX_MICRO_BATCH_ALIASES) {
        this.flushMicroBatch();
      } else if (this.microBatchTimer === null) {
        this.microBatchTimer = setTimeout(() => this.flushMicroBatch(), MICRO_BATCH_WINDOW_MS);
      }
    }

    if (directToFetch.length > 0) {
      for (let offset = 0; offset < directToFetch.length; offset += MAX_MICRO_BATCH_ALIASES) {
        const slice = directToFetch.slice(offset, offset + MAX_MICRO_BATCH_ALIASES);
        const fetched = await this.executeRawPagesList(slice);
        for (const [k, page] of fetched) result.set(k, page);
      }
    }

    if (pendingPromises.size > 0) {
      const settled = await Promise.all([...pendingPromises.entries()].map(async ([k, p]) => [k, await p] as const));
      for (const [k, page] of settled) result.set(k, page);
    }
    return result;
  }

  async readRawRowsByIds(table: string, ids: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
    const entity = resolveEnvioEntityName(table);
    const fields = ENTITY_FIELDS[entity]!;
    const found = new Map<string, Record<string, unknown>>();
    if (ids.length === 0) return found;
    const unique = [...new Set(ids)];
    const chunkSize = Math.min(IDS_CHUNK, this.maxPageSize);
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const data = await this.execute<Record<string, unknown>>(
        `query EnvioByIds($ids: [String!]!, $limit: Int!) { ${entity}(where: { id: { _in: $ids } }, limit: $limit) { ${fields} } }`,
        { ids: chunk, limit: this.maxPageSize },
      );
      for (const row of requireArrayField<Record<string, unknown>>(data, entity)) found.set(String(row.id), row);
    }
    return found;
  }

  async readRawRowsByTxLogBatch(
    table: string,
    chainId: number,
    keys: readonly { txHash: string; logIndex: number }[],
  ): Promise<Map<string, Record<string, unknown>>> {
    const entity = resolveEnvioEntityName(table);
    const fields = ENTITY_FIELDS[entity]!;
    const found = new Map<string, Record<string, unknown>>();
    if (keys.length === 0) return found;
    const wanted = new Set(keys.map((k) => `${k.txHash.toLowerCase()}:${k.logIndex}`));
    const uniqueHashes = [...new Set(keys.map((k) => k.txHash.toLowerCase()))];
    for (let i = 0; i < uniqueHashes.length; i += TX_HASH_CHUNK) {
      const chunk = uniqueHashes.slice(i, i + TX_HASH_CHUNK);
      let afterId = '';
      while (true) {
        const data = await this.execute<Record<string, unknown>>(
          `query EnvioByTx($chainId: Int!, $hashes: [String!]!, $afterId: String!, $limit: Int!) {`
          + ` ${entity}(where: { chainId: { _eq: $chainId }, txHash: { _in: $hashes }, id: { _gt: $afterId } },`
          + ` order_by: [{ id: asc }], limit: $limit) { ${fields} } }`,
          { chainId, hashes: chunk, afterId, limit: this.maxPageSize },
        );
        const rows = requireArrayField<Record<string, unknown>>(data, entity);
        for (const row of rows) {
          const key = `${String(row.txHash).toLowerCase()}:${Number(row.logIndex)}`;
          if (wanted.has(key)) found.set(key, row);
        }
        if (rows.length < this.maxPageSize) break;
        const nextId = String(rows[rows.length - 1]!.id);
        if (nextId === afterId) break;
        afterId = nextId;
      }
    }
    return found;
  }

  async readRawWindowKeys(table: string, chainId: number, windowStart: bigint, fence: bigint): Promise<CanonicalEventKey[]> {
    const entity = resolveEnvioEntityName(table);
    const keys: CanonicalEventKey[] = [];
    let afterBlock = windowStart - 1n;
    let afterLog = -1;
    let afterId = '';
    while (true) {
      const data = await this.execute<Record<string, unknown>>(
        `query EnvioWindowKeys($chainId: Int!, $start: numeric!, $fence: numeric!, $afterBlock: numeric!, $afterLog: Int!, $afterId: String!, $limit: Int!) {`
        + ` ${entity}(where: { chainId: { _eq: $chainId }, blockNumber: { _gte: $start, _lte: $fence }, _or: [`
        + `{ blockNumber: { _gt: $afterBlock } },`
        + `{ blockNumber: { _eq: $afterBlock }, logIndex: { _gt: $afterLog } },`
        + `{ blockNumber: { _eq: $afterBlock }, logIndex: { _eq: $afterLog }, id: { _gt: $afterId } }`
        + `] }, order_by: [{ blockNumber: asc }, { logIndex: asc }, { id: asc }], limit: $limit) { id blockNumber logIndex txHash blockHash } }`,
        {
          chainId,
          start: windowStart.toString(),
          fence: fence.toString(),
          afterBlock: afterBlock.toString(),
          afterLog,
          afterId,
          limit: this.maxPageSize,
        },
      );
      const rows = requireArrayField<{ id: string; blockNumber: string; logIndex: number; txHash: string; blockHash: string }>(data, entity);
      for (const row of rows) {
        keys.push({
          txHash: String(row.txHash).toLowerCase(),
          logIndex: Number(row.logIndex),
          blockHash: String(row.blockHash).toLowerCase(),
        });
      }
      if (rows.length < this.maxPageSize) break;
      const last = rows[rows.length - 1]!;
      const nextBlock = BigInt(String(last.blockNumber));
      const nextLog = Number(last.logIndex);
      const nextId = String(last.id);
      if (nextBlock === afterBlock && nextLog === afterLog && nextId === afterId) {
        throw new Error(`Envio window key cursor stalled at (${nextBlock}, ${nextLog}, ${nextId})`);
      }
      afterBlock = nextBlock;
      afterLog = nextLog;
      afterId = nextId;
    }
    return keys;
  }

  async readV2SyncsBatch(
    table: string,
    chainId: number,
    pairs: readonly { pairAddress: string; txHash: string }[],
  ): Promise<Map<string, EnvioGraphqlV2SyncPoint[]>> {
    const entity = resolveEnvioEntityName(table);
    const syncMap = new Map<string, EnvioGraphqlV2SyncPoint[]>();
    if (pairs.length === 0) return syncMap;
    const wanted = new Set(pairs.map((p) => `${p.pairAddress.toLowerCase()}:${p.txHash.toLowerCase()}`));
    const uniqueHashes = [...new Set(pairs.map((p) => p.txHash.toLowerCase()))];
    type SyncRow = { id: string; pairAddress: string; txHash: string; logIndex: number; reserve0: string; reserve1: string };
    const ingest = (rows: readonly SyncRow[]) => {
      for (const row of rows) {
        const key = `${String(row.pairAddress).toLowerCase()}:${String(row.txHash).toLowerCase()}`;
        if (!wanted.has(key)) continue;
        const list = syncMap.get(key) ?? [];
        list.push({ logIndex: Number(row.logIndex), reserve0: BigInt(row.reserve0), reserve1: BigInt(row.reserve1) });
        syncMap.set(key, list);
      }
    };
    // Group up to 4 chunks (1,000 txHashes) into ONE aliased GraphQL HTTP request; only paginate overflowed chunks.
    const ALIAS_GROUP = 4;
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueHashes.length; i += TX_HASH_CHUNK) chunks.push(uniqueHashes.slice(i, i + TX_HASH_CHUNK));
    for (let g = 0; g < chunks.length; g += ALIAS_GROUP) {
      const group = chunks.slice(g, g + ALIAS_GROUP);
      const varDecls = ['$chainId: Int!', '$limit: Int!'];
      const selections: string[] = [];
      const variables: Record<string, unknown> = { chainId, limit: this.maxPageSize };
      group.forEach((chunk, idx) => {
        const alias = `c${idx}`;
        varDecls.push(`$${alias}: [String!]!`);
        variables[alias] = chunk;
        selections.push(
          `${alias}: ${entity}(where: { chainId: { _eq: $chainId }, txHash: { _in: $${alias} } },`
          + ' order_by: [{ id: asc }], limit: $limit) { id pairAddress txHash logIndex reserve0 reserve1 }',
        );
      });
      const data = await this.execute<Record<string, unknown>>(
        `query EnvioV2SyncBatch(${varDecls.join(', ')}) { ${selections.join(' ')} }`,
        variables,
      );
      for (let idx = 0; idx < group.length; idx += 1) {
        const batch = requireArrayField<SyncRow>(data, `c${idx}`);
        ingest(batch);
        if (batch.length < this.maxPageSize) continue;
        let afterId = String(batch[batch.length - 1]!.id);
        while (true) {
          const overflow = await this.execute<Record<string, unknown>>(
            `query EnvioV2SyncMore($chainId: Int!, $hashes: [String!]!, $afterId: String!, $limit: Int!) {`
            + ` ${entity}(where: { chainId: { _eq: $chainId }, txHash: { _in: $hashes }, id: { _gt: $afterId } },`
            + ' order_by: [{ id: asc }], limit: $limit) { id pairAddress txHash logIndex reserve0 reserve1 } }',
            { chainId, hashes: group[idx]!, afterId, limit: this.maxPageSize },
          );
          const more = requireArrayField<SyncRow>(overflow, entity);
          ingest(more);
          if (more.length < this.maxPageSize) break;
          const nextId = String(more[more.length - 1]!.id);
          if (nextId === afterId) break;
          afterId = nextId;
        }
      }
    }
    for (const list of syncMap.values()) list.sort((a, b) => a.logIndex - b.logIndex);
    return syncMap;
  }

  /** Batch lookup of raw parent rows (launches, lifecycles, pool creations, or bounded parity swaps) by an indexed address/poolId field. */
  async readRawRowsByFieldValues(
    table: string,
    chainId: number,
    field: EnvioLookupField,
    values: readonly string[],
    blockRange?: { fromBlock: bigint; toBlock: bigint },
  ): Promise<Record<string, unknown>[]> {
    assertSafeLookupField(field);
    const entity = resolveEnvioEntityName(table);
    const fields = ENTITY_FIELDS[entity]!;
    if (values.length === 0) return [];
    const unique = [...new Set(values.map((v) => v.toLowerCase()))];
    const rows: Record<string, unknown>[] = [];
    const hasBlockRange = blockRange !== undefined;
    for (let i = 0; i < unique.length; i += FIELD_LOOKUP_CHUNK) {
      const chunk = unique.slice(i, i + FIELD_LOOKUP_CHUNK);
      let afterId = '';
      while (true) {
        const query = hasBlockRange
          ? `query EnvioByFieldBounded($chainId: Int!, $vals: [String!]!, $fromBlock: numeric!, $toBlock: numeric!, $afterId: String!, $limit: Int!) {`
            + ` ${entity}(where: { chainId: { _eq: $chainId }, ${field}: { _in: $vals }, blockNumber: { _gte: $fromBlock, _lte: $toBlock }, id: { _gt: $afterId } },`
            + ` order_by: [{ id: asc }], limit: $limit) { ${fields} } }`
          : `query EnvioByField($chainId: Int!, $vals: [String!]!, $afterId: String!, $limit: Int!) {`
            + ` ${entity}(where: { chainId: { _eq: $chainId }, ${field}: { _in: $vals }, id: { _gt: $afterId } },`
            + ` order_by: [{ id: asc }], limit: $limit) { ${fields} } }`;
        const variables: Record<string, unknown> = hasBlockRange
          ? { chainId, vals: chunk, fromBlock: blockRange.fromBlock.toString(), toBlock: blockRange.toBlock.toString(), afterId, limit: this.maxPageSize }
          : { chainId, vals: chunk, afterId, limit: this.maxPageSize };
        const data = await this.execute<Record<string, unknown>>(query, variables);
        const batch = requireArrayField<Record<string, unknown>>(data, entity);
        rows.push(...batch);
        if (batch.length < this.maxPageSize) break;
        const nextId = String(batch[batch.length - 1]!.id);
        if (nextId === afterId) break;
        afterId = nextId;
      }
    }
    rows.sort((a, b) => {
      const ba = BigInt(String(a.blockNumber));
      const bb = BigInt(String(b.blockNumber));
      if (ba !== bb) return ba < bb ? -1 : 1;
      return Number(a.logIndex) - Number(b.logIndex);
    });
    return rows;
  }

  async end(): Promise<void> {
    if (this.microBatchTimer !== null) {
      clearTimeout(this.microBatchTimer);
      this.microBatchTimer = null;
    }
    const stranded = this.pendingMicroBatch;
    this.pendingMicroBatch = [];
    const err = new Error('EnvioGraphqlClient closed');
    for (const item of stranded) {
      if (this.pageCache.get(item.cacheKey)?.promise === item.promise) this.pageCache.delete(item.cacheKey);
      item.reject(err);
    }
  }
}

export type EnvioReadSource = Pool | EnvioGraphqlClient;

export function isEnvioGraphqlClient(source: unknown): source is EnvioGraphqlClient {
  return typeof source === 'object' && source !== null && ENVIO_GRAPHQL_BRAND in source;
}
