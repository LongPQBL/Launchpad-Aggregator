import { describe, expect, it, vi } from 'vitest';
import { createEnvioGraphqlPageCache, createEnvioGraphqlRateLimiter, EnvioGraphqlClient, ENVIO_GRAPHQL_MAX_PAGE_SIZE, isEnvioGraphqlClient, resolveEnvioEntityName } from './envioGraphql.js';

function jsonResponse(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...extraHeaders } });
}

describe('EnvioGraphqlClient', () => {
  it('validates entity names and endpoint schemes strictly', () => {
    expect(resolveEnvioEntityName('envio."RawLaunch"')).toBe('RawLaunch');
    expect(resolveEnvioEntityName('RawV4Swap')).toBe('RawV4Swap');
    expect(() => resolveEnvioEntityName('envio."Users"; DROP TABLE x')).toThrow(/Unsupported Envio GraphQL entity/);
    expect(() => new EnvioGraphqlClient({ endpoint: 'http://169.254.169.254/latest' })).toThrow(/must use https/);
    expect(() => new EnvioGraphqlClient({ endpoint: 'file:///etc/passwd' })).toThrow(/must use https/);
    const local = new EnvioGraphqlClient({ endpoint: 'http://127.0.0.1:8080/v1/graphql' });
    expect(isEnvioGraphqlClient(local)).toBe(true);
    expect(isEnvioGraphqlClient({})).toBe(false);
  });

  it('reads chain progress from _meta with progressBlock and sourceBlock', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: { _meta: [{ chainId: 4663, progressBlock: 130_000_000, sourceBlock: 130_000_010, isReady: true }] },
    }));
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: fetchImpl as never });
    const progress = await client.readProgress(4663);
    expect(progress).toEqual({ processedBlock: 130_000_000n, headBlock: 130_000_010n, isReady: true });
  });

  it('batches multiple stream keyset pages into a single GraphQL HTTP request', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      expect(body.query).toContain('s0: RawLaunch(');
      expect(body.query).toContain('s1: RawV4Swap(');
      expect(body.variables.s0_n).toBe(1000);
      return jsonResponse({
        data: {
          s0: [{ id: '4663-a', blockNumber: '120700001', logIndex: 2, tokenAddress: '0x1' }],
          s1: [],
        },
      });
    });
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: fetchImpl as never });
    const pages = await client.readRawPagesBatch([
      { key: 'v1-launch', table: 'envio."RawLaunch"', chainId: 4663, after: { blockNumber: 120700000n, logIndex: -1, rawId: '' }, fence: 130000000n, limit: ENVIO_GRAPHQL_MAX_PAGE_SIZE },
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after: { blockNumber: 120700000n, logIndex: -1, rawId: '' }, fence: 130000000n, limit: ENVIO_GRAPHQL_MAX_PAGE_SIZE },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(pages.get('v1-launch')?.lastPosition).toEqual({ blockNumber: 120700001n, logIndex: 2, rawId: '4663-a' });
    expect(pages.get('v4-swap')?.lastPosition).toBeNull();
  });

  it('rejects page limits above Hasura maxPageSize so page-full detection can never skip rows', async () => {
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: vi.fn() as never });
    await expect(client.readRawPage({
      table: 'envio."RawSwap"', chainId: 4663, after: { blockNumber: 0n, logIndex: -1, rawId: '' }, fence: 100n, limit: 5000,
    })).rejects.toThrow(/max 1000/);
  });

  it('sorts V2 sync points ascending by logIndex per (pairAddress, txHash)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: {
        c0: [
          { id: '2', pairAddress: '0xPair', txHash: '0xTx', logIndex: 9, reserve0: '200', reserve1: '400' },
          { id: '1', pairAddress: '0xPair', txHash: '0xTx', logIndex: 3, reserve0: '100', reserve1: '200' },
        ],
      },
    }));
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: fetchImpl as never });
    const map = await client.readV2SyncsBatch('envio."RawV2Sync"', 4663, [{ pairAddress: '0xpair', txHash: '0xtx' }]);
    expect(map.get('0xpair:0xtx')).toEqual([
      { logIndex: 3, reserve0: 100n, reserve1: 200n },
      { logIndex: 9, reserve0: 200n, reserve1: 400n },
    ]);
  });

  it('reads raw rows by allowlisted lookup field values and rejects arbitrary field names', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      expect(body.query).toContain('poolAddress: { _in: $vals }');
      expect(body.variables.vals).toEqual(['0xabc']);
      return jsonResponse({
        data: {
          RawLaunch: [{ id: '4663-1', blockNumber: '100', logIndex: 1, poolAddress: '0xabc' }],
        },
      });
    });
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: fetchImpl as never });
    const rows = await client.readRawRowsByFieldValues('envio."RawLaunch"', 4663, 'poolAddress', ['0xABC', '0xabc']);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.poolAddress).toBe('0xabc');
    await expect(
      client.readRawRowsByFieldValues('envio."RawLaunch"', 4663, 'id; DROP TABLE x' as never, ['0xabc']),
    ).rejects.toThrow(/Unsupported Envio lookup field/);
  });

  it('bounds readRawRowsByFieldValues with blockNumber _gte/_lte when blockRange is supplied', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      expect(body.query).toContain('blockNumber: { _gte: $fromBlock, _lte: $toBlock }');
      expect(body.variables.fromBlock).toBe('130000000');
      expect(body.variables.toBlock).toBe('130005000');
      return jsonResponse({ data: { RawV3Swap: [] } });
    });
    const client = new EnvioGraphqlClient({ endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql', fetchImpl: fetchImpl as never });
    const rows = await client.readRawRowsByFieldValues('envio."RawV3Swap"', 4663, 'poolAddress', ['0xpool'], {
      fromBlock: 130_000_000n, toBlock: 130_005_000n,
    });
    expect(rows).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('coalesces identical readRawPagesBatch calls via pageCache and flushes cleanly on clearPageCache()', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return jsonResponse({
        data: { s0: [{ id: `4663-${calls}`, blockNumber: '130000001', logIndex: 0 }] },
      });
    });
    const client = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      enablePageCache: true,
    });
    const req = {
      key: 'swap', table: 'envio."RawV4Swap"', chainId: 4663,
      after: { blockNumber: 130_000_000n, logIndex: -1, rawId: '' }, fence: 130_000_500n, limit: 1000,
    };
    const [a, b] = await Promise.all([client.readRawPagesBatch([req]), client.readRawPagesBatch([req])]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a.get('swap')?.rows[0]?.id).toBe('4663-1');
    expect(b.get('swap')?.rows[0]?.id).toBe('4663-1');
    client.clearPageCache();
    const c = await client.readRawPagesBatch([req]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(c.get('swap')?.rows[0]?.id).toBe('4663-2');
  });

  it('micro-batches distinct concurrent readRawPagesBatch callers into one GraphQL HTTP call', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: {
        s0: [{ id: '4663-v4', blockNumber: '130000001', logIndex: 0 }],
        s1: [{ id: '4663-v3', blockNumber: '130000002', logIndex: 1 }],
      },
    }));
    const client = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      enablePageCache: true,
    });
    const reqA = {
      key: 'v4', table: 'envio."RawV4Swap"', chainId: 4663,
      after: { blockNumber: 130_000_000n, logIndex: -1, rawId: '' }, fence: 130_000_500n, limit: 1000,
    };
    const reqB = {
      key: 'v3', table: 'envio."RawV3Swap"', chainId: 4663,
      after: { blockNumber: 130_000_000n, logIndex: -1, rawId: '' }, fence: 130_000_500n, limit: 1000,
    };
    const [a, b] = await Promise.all([client.readRawPagesBatch([reqA]), client.readRawPagesBatch([reqB])]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a.get('v4')?.rows[0]?.id).toBe('4663-v4');
    expect(b.get('v3')?.rows[0]?.id).toBe('4663-v3');
  });

  it('polls _meta + streams in 1 HTTP round-trip, filters strictly to <= progressBlock, and serves both tail & history clients from shared pageCache', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      expect(body.query).toContain('_meta { chainId progressBlock sourceBlock isReady }');
      expect(body.query).toContain('s0: RawV4Swap(');
      return jsonResponse({
        data: {
          _meta: [{ chainId: 4663, progressBlock: 130_000_010, sourceBlock: 130_000_012, isReady: true }],
          s0: [
            { id: '4663-in-fence', blockNumber: '130000009', logIndex: 1 },
            { id: '4663-above-fence', blockNumber: '130000011', logIndex: 0 },
          ],
        },
      });
    });
    const sharedCache = createEnvioGraphqlPageCache();
    const tailClient = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      pageCache: sharedCache,
    });
    const historyClient = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      pageCache: sharedCache,
    });
    const after = { blockNumber: 130_000_000n, logIndex: 2_147_483_647, rawId: '' };
    const progress = await tailClient.pollProgressAndPrefetchPages(4663, [
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after, limit: 1000 },
      // Duplicate entity+cursor (e.g. syncV4Pools 'swap') must deduplicate into one GraphQL alias
      { key: 'v4:swap', table: 'envio."RawV4Swap"', chainId: 4663, after, limit: 1000 },
    ]);
    expect(progress).toEqual({ processedBlock: 130_000_010n, headBlock: 130_000_012n, isReady: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Both tail and history hit shared pageCache with 0 extra HTTP requests and only rows <= progressBlock.
    const tailPage = await tailClient.readRawPagesBatch([
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after, fence: 130_000_010n, limit: 1000 },
    ]);
    const historyPage = await historyClient.readRawPagesBatch([
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after, fence: 130_000_010n, limit: 1000 },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(tailPage.get('v4-swap')?.rows.map((r) => r.id)).toEqual(['4663-in-fence']);
    expect(historyPage.get('v4-swap')?.rows.map((r) => r.id)).toEqual(['4663-in-fence']);
  });

  it('skips seeding pageCache when a combined poll stream hits limit so bounded paging reads safely', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          data: {
            _meta: [{ chainId: 4663, progressBlock: 130_000_010, sourceBlock: 130_000_010, isReady: true }],
            s0: [
              { id: '4663-1', blockNumber: '130000001', logIndex: 0 },
              { id: '4663-2', blockNumber: '130000002', logIndex: 0 },
            ],
          },
        });
      }
      return jsonResponse({
        data: { s0: [{ id: '4663-bounded', blockNumber: '130000001', logIndex: 0 }] },
      });
    });
    const client = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      enablePageCache: true,
    });
    const after = { blockNumber: 130_000_000n, logIndex: 0, rawId: '' };
    await client.pollProgressAndPrefetchPages(4663, [
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after, limit: 2 },
    ]);
    const bounded = await client.readRawPagesBatch([
      { key: 'v4-swap', table: 'envio."RawV4Swap"', chainId: 4663, after, fence: 130_000_010n, limit: 2 },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(bounded.get('v4-swap')?.rows[0]?.id).toBe('4663-bounded');
  });

  it('honors x-ratelimit-reset on HTTP 429 when retry-after is absent and pre-emptively paces on x-ratelimit-remaining', async () => {
    vi.useFakeTimers();
    try {
      const limiter = createEnvioGraphqlRateLimiter(100, 2);
      // Envio Cloud returns x-ratelimit-reset without retry-after on 429.
      const backoffMs = limiter.onRateLimited(null, 0, 12);
      expect(backoffMs).toBeGreaterThanOrEqual(12_250);
      expect(backoffMs).toBeLessThanOrEqual(12_750);

      // Advance past the 429 backoff window, then verify pre-emptive pause when remaining <= 3.
      await vi.advanceTimersByTimeAsync(13_000);
      limiter.onHeaders?.(2, 5);
      let settled = false;
      const pacing = limiter.pace().then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(4_500);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await pacing;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes x-ratelimit-remaining and x-ratelimit-reset headers from responses to the rate limiter and retries 429 cleanly', async () => {
    vi.useFakeTimers();
    try {
      const onHeaders = vi.fn();
      const onRateLimited = vi.fn(() => 50);
      let call = 0;
      const fetchImpl = vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse({ error: 'rate limited' }, 429, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '15' });
        }
        return jsonResponse(
          { data: { _meta: [{ chainId: 4663, progressBlock: 131_580_000, sourceBlock: 131_580_001, isReady: true }] } },
          200,
          { 'x-ratelimit-remaining': '99', 'x-ratelimit-reset': '59' },
        );
      });
      const client = new EnvioGraphqlClient({
        endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
        fetchImpl: fetchImpl as never,
        rateLimiter: { pace: async () => {}, onHeaders, onRateLimited, onSuccess: () => {} },
      });
      const promise = client.readProgress(4663);
      await vi.advanceTimersByTimeAsync(100);
      const progress = await promise;
      expect(progress.processedBlock).toBe(131_580_000n);
      expect(onRateLimited).toHaveBeenCalledWith(null, 0, 15);
      expect(onHeaders).toHaveBeenCalledWith(99, 59);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps concurrent in-flight requests via acquire()', async () => {
    const limiter = createEnvioGraphqlRateLimiter(10, 2);
    const r1 = await limiter.acquire!();
    const r2 = await limiter.acquire!();
    let thirdAcquired = false;
    const third = limiter.acquire!().then((release) => {
      thirdAcquired = true;
      return release;
    });
    await Promise.resolve();
    expect(thirdAcquired).toBe(false);
    r1();
    const r3 = await third;
    expect(thirdAcquired).toBe(true);
    r2();
    r3();
  });

  it('stitches contiguous historyMultiSlice ranges losslessly in 1 HTTP call and truncates safely on slice overflow', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      call += 1;
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      expect(body.query).toContain('s0_0: RawV4Swap(');
      expect(body.query).toContain('s0_1: RawV4Swap(');
      if (call === 1) {
        // All slices < limit (100) -> stitch every slice cleanly and confirm exact end of final slice.
        const data: Record<string, unknown> = {};
        for (let k = 0; k < 10; k += 1) {
          const baseBlock = 120_000_000 + k * 12_000 + 50;
          data[`s0_${k}`] = k < 2 ? [{ id: `4663-${k}`, blockNumber: String(baseBlock), logIndex: k }] : [];
        }
        return jsonResponse({ data });
      }
      // Call 2: slice 1 hits limit (100 rows) -> keep slices 0+1, discard slice 2+, and confirm lastRow.blockNumber - 1.
      const overflowSlice = Array.from({ length: 100 }, (_, i) => ({
        id: `4663-ov-${i}`,
        blockNumber: String(120_200_000 + i),
        logIndex: i,
      }));
      const data: Record<string, unknown> = {
        s0_0: [{ id: '4663-first', blockNumber: '120100010', logIndex: 1 }],
        s0_1: overflowSlice,
        s0_2: [{ id: '4663-must-discard', blockNumber: '120300010', logIndex: 0 }],
      };
      for (let k = 3; k < 10; k += 1) data[`s0_${k}`] = [];
      return jsonResponse({ data });
    });

    const client = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
      historyMultiSlice: true,
    });

    const page1 = await client.readRawPagesBatch([{
      key: 'v4-swap',
      table: 'envio."RawV4Swap"',
      chainId: 4663,
      after: { blockNumber: 120_000_000n, logIndex: -1, rawId: '' },
      fence: 130_000_000n,
      limit: 100,
    }]);
    const p1 = page1.get('v4-swap')!;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(p1.rows.map((r) => r.id)).toEqual(['4663-0', '4663-1']);
    expect(p1.confirmedBlock).toBe(120_120_000n);
    expect(p1.lastPosition).toEqual({ blockNumber: 120_120_000n, logIndex: 2_147_483_647, rawId: '' });
    expect(p1.hasMore).toBe(true);

    const page2 = await client.readRawPagesBatch([{
      key: 'v4-swap',
      table: 'envio."RawV4Swap"',
      chainId: 4663,
      after: p1.lastPosition!,
      fence: 130_000_000n,
      limit: 100,
    }]);
    const p2 = page2.get('v4-swap')!;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(p2.rows).toHaveLength(101);
    expect(p2.rows.some((r) => r.id === '4663-must-discard')).toBe(false);
    expect(p2.lastPosition).toEqual({ blockNumber: 120_200_099n, logIndex: 99, rawId: '4663-ov-99' });
    expect(p2.confirmedBlock).toBe(120_200_098n);
    expect(p2.hasMore).toBe(true);
  });

  it('uses Envio primary-key id lookup in readRawRowsByTxLogBatch when blockHash is supplied and falls back to txHash only for misses', async () => {
    const queries: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      queries.push(body.query);
      if (body.query.includes('query EnvioByIds')) {
        return jsonResponse({
          data: {
            RawV4Swap: [{
              id: '4663-0xblk1-0xtx1-5',
              txHash: '0xtx1',
              logIndex: 5,
              sqrtPriceX96: '12345',
            }],
          },
        });
      }
      return jsonResponse({
        data: {
          RawV4Swap: [{
            id: '4663-0xreorged-0xtx2-9',
            txHash: '0xtx2',
            logIndex: 9,
            sqrtPriceX96: '67890',
          }],
        },
      });
    });
    const client = new EnvioGraphqlClient({
      endpoint: 'https://indexer.dev.hyperindex.xyz/test/v1/graphql',
      fetchImpl: fetchImpl as never,
    });

    // 100% hit via primary key -> zero EnvioByTx scan queries.
    const pkOnly = await client.readRawRowsByTxLogBatch('envio."RawV4Swap"', 4663, [
      { txHash: '0xTX1', logIndex: 5, blockHash: '0xBLK1' },
    ]);
    expect(pkOnly.get('0xtx1:5')?.sqrtPriceX96).toBe('12345');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('query EnvioByIds');

    // Partial PK miss falls back cleanly to EnvioByTx only for the missed key.
    queries.length = 0;
    const mixed = await client.readRawRowsByTxLogBatch('envio."RawV4Swap"', 4663, [
      { txHash: '0xtx1', logIndex: 5, blockHash: '0xblk1' },
      { txHash: '0xtx2', logIndex: 9, blockHash: '0xoldblk' },
    ]);
    expect(mixed.get('0xtx1:5')?.sqrtPriceX96).toBe('12345');
    expect(mixed.get('0xtx2:9')?.sqrtPriceX96).toBe('67890');
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain('query EnvioByIds');
    expect(queries[1]).toContain('query EnvioByTx');
  });
});
