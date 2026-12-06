import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from './server.js';
import { decodeMetricCursor, encodeMetricCursor, InvalidMetricCursorError } from './metricCursor.js';
import { decodeVolumeCursor, encodeVolumeCursor, InvalidVolumeCursorError } from './volumeCursor.js';
import { readCurrentTvl } from '../market/tvlStats.js';

function makeApp() {
  const emptyPage = async () => ({ items: [], nextCursor: null });
  return createApiServer({
    feOrigin: 'http://localhost:3000',
    security: { globalPerMinute: 1000, heavyPerMinute: 2 },
    data: {
      listSources: async () => [],
      getCoverage: async () => ({ complete: true, pendingSourceIds: [], missingRanges: [] }),
      listLaunches: emptyPage,
      getLaunch: async () => null,
      listTrades: emptyPage,
      listTransactions: emptyPage,
      listAllTransactions: emptyPage,
      listCandles: async () => ({ items: [], complete: true }),
      listUsdCandles: async () => ({ items: [], complete: true }),
    },
    search: { search: async () => ({ tokens: [], pools: [] }) },
    wallets: { listPositions: async () => ({ items: [] }) },
  });
}

describe('red-team API DoS and RPC-lag hardening', () => {
  it('rejects oversized search strings and oversized chainId/platform filter lists on /v1/launches and /v1/transactions', async () => {
    const app = await makeApp();
    try {
      const longSearch = await app.inject({ method: 'GET', url: `/v1/launches?search=${encodeURIComponent('%'.repeat(101))}` });
      expect(longSearch.statusCode).toBe(400);

      const manyChains = Array.from({ length: 21 }, () => '4663').join(',');
      expect((await app.inject({ method: 'GET', url: `/v1/launches?chainId=${manyChains}` })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: `/v1/transactions?chainId=${manyChains}` })).statusCode).toBe(400);

      const manyPlatforms = Array.from({ length: 21 }, () => 'pons').join(',');
      expect((await app.inject({ method: 'GET', url: `/v1/launches?platform=${manyPlatforms}` })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('caps /v1/search offset to prevent expensive deep-offset scans', async () => {
    const app = await makeApp();
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/search?q=pons&offset=1001' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/search?q=pons&offset=1000' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('applies heavyRoute rate limiting to /v1/wallets/:address/positions', async () => {
    const app = await makeApp();
    try {
      const addr = '0x1111111111111111111111111111111111111111';
      expect((await app.inject({ method: 'GET', url: `/v1/wallets/${addr}/positions` })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: `/v1/wallets/${addr}/positions` })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: `/v1/wallets/${addr}/positions` })).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('returns rpc_behind_launch instead of phase_unverified when a lagging RPC trails a brand-new launch block', async () => {
    const readContract = vi.fn();
    const client = {
      chain: { id: 4663 },
      getBlockNumber: vi.fn().mockResolvedValue(131355020n),
      readContract,
    };
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const tvl = await readCurrentTvl(pool as never, client as never, {
      chainId: 4663,
      token: '0xee2419b73e9ea68f6c8c1f1953d406fee8b4ea32',
      quote: '0x0000000000000000000000000000000000000000',
      tokenDecimals: 18,
      quoteDecimals: 18,
      platform: 'pons',
      protocolVersion: 'v2',
      factory: '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e',
      lifecycleStatus: 'trading',
      venue: { kind: 'curve', ref: '0x1d4e8dfe024bc8caa99558496abada8f93b25485' },
      v4PoolFee: null,
      v4TickSpacing: null,
      minBlockNumber: 131355029n,
    });
    expect(tvl.tvlUnavailableReason).toBe('rpc_behind_launch');
    expect(tvl.tvlBlockNumber).toBe('131355020');
    expect(readContract).not.toHaveBeenCalled();
  });

  it('rejects duplicate array query params, int4 overflow values, deep metric offsets, and extra-dot signed cursors', async () => {
    const app = await makeApp();
    try {
      // Duplicate query params must return 400, never crash with 500 TypeError (value.split is not a function).
      expect((await app.inject({ method: 'GET', url: '/v1/launches?chainId=4663&chainId=1' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/launches?platform=pons&platform=other' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/transactions?chainId=4663&chainId=1' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/search?q=a&q=b' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/search?q=pons&chainId=4663&chainId=1' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/wallets/0x1111111111111111111111111111111111111111/positions?chainId=4663&chainId=1' })).statusCode).toBe(400);

      // PG int4 overflow (> 2_147_483_647) must return 400, never PG 22003 500.
      expect((await app.inject({ method: 'GET', url: '/v1/launches?chainId=9007199254740991' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/search?q=pons&chainId=9007199254740991' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/launches/4663/0x1111111111111111111111111111111111111111/candles?before=9007199254740991' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/v1/launches/4663/0x1111111111111111111111111111111111111111/candles?before=1700000000&before=1700000001' })).statusCode).toBe(400);
    } finally {
      await app.close();
    }

    // Deep metric offset > 2_000 is rejected.
    const deepCursor = encodeMetricCursor({ version: 1, sort: 'fdvUsd', direction: 'desc', offset: 2_001 });
    expect(() => decodeMetricCursor(deepCursor, 'fdvUsd', 'desc')).toThrow(InvalidMetricCursorError);
    const okCursor = encodeMetricCursor({ version: 1, sort: 'fdvUsd', direction: 'desc', offset: 2_000 });
    expect(decodeMetricCursor(okCursor, 'fdvUsd', 'desc').offset).toBe(2_000);

    // Volume cursor with trailing dot suffix is rejected.
    const secret = 'test-secret-key';
    const validVol = encodeVolumeCursor({
      version: 2, sort: 'volume24hUsd', issuedAt: 1_700_000_000, rankOrder: 0, volumeUsd: '100',
      launchBlock: '100', launchTxHash: '0x' + 'a'.repeat(64), launchLogIndex: 1,
    }, secret);
    expect(() => decodeVolumeCursor(`${validVol}.junk`, secret, 1_700_000_010)).toThrow(InvalidVolumeCursorError);
  });
});
