import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { resetRateLimitForTests } from '@/lib/rpc-proxy';

describe('/api/rpc multi-chain route', () => {
  afterEach(() => {
    resetRateLimitForTests();
    vi.restoreAllMocks();
  });

  it('rejects unsupported or malformed chainId query parameters with 400', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const inactive = await POST(new Request('http://localhost:3000/api/rpc?chainId=8453', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    }));
    expect(inactive.status).toBe(400);

    const malformed = await POST(new Request('http://localhost:3000/api/rpc?chainId=abc', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    }));
    expect(malformed.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards valid read calls for the default chain and explicit active chainId=4663', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x10' }), { status: 200 }),
    );

    const response = await POST(new Request('http://localhost:3000/api/rpc?chainId=4663', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    }));
    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
