import { describe, expect, it, vi } from 'vitest';
import { createEnvioGraphqlPageCache, EnvioGraphqlClient, ENVIO_GRAPHQL_MAX_PAGE_SIZE, isEnvioGraphqlClient, resolveEnvioEntityName } from './envioGraphql.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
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
});
