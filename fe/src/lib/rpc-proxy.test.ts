import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BATCH, allowRequest, forwardRpc, resetRateLimitForTests, resolveClientKey } from './rpc-proxy';

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/rpc', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });
const call = (method: string) => ({ jsonrpc: '2.0', id: 1, method, params: [] });

describe('forwardRpc', () => {
  beforeEach(() => resetRateLimitForTests());

  it('forwards an allowed read call to the upstream and returns its answer', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"jsonrpc":"2.0","id":1,"result":"0x10"}', { status: 200 }));
    const response = await forwardRpc(post(call('eth_blockNumber')), 'https://upstream.example/key', fetchImpl as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: '0x10' });
    expect(fetchImpl).toHaveBeenCalledWith('https://upstream.example/key', expect.objectContaining({ method: 'POST' }));
  });
  it('forwards a simulation (the transfer-fee check of the trade panel uses eth_simulateV1)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"jsonrpc":"2.0","id":1,"result":[]}'));
    expect((await forwardRpc(post(call('eth_simulateV1')), 'https://u.example', fetchImpl as never)).status).toBe(200);
  });
  it('forwards a batch of allowed calls', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('[]'));
    const response = await forwardRpc(post([call('eth_call'), call('eth_getBalance')]), 'https://u.example', fetchImpl as never);
    expect(response.status).toBe(200);
  });
  it('refuses a method that is not a read, without calling the upstream', async () => {
    const fetchImpl = vi.fn();
    const response = await forwardRpc(post(call('eth_sendRawTransaction')), 'https://u.example', fetchImpl as never);
    expect(response.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('refuses a batch with one forbidden call, and an oversized batch', async () => {
    const fetchImpl = vi.fn();
    expect((await forwardRpc(post([call('eth_call'), call('debug_traceTransaction')]), 'https://u.example', fetchImpl as never)).status).toBe(403);
    expect((await forwardRpc(post(Array.from({ length: MAX_BATCH + 1 }, () => call('eth_call'))), 'https://u.example', fetchImpl as never)).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects malformed and oversized bodies', async () => {
    const fetchImpl = vi.fn();
    expect((await forwardRpc(post('not json'), 'https://u.example', fetchImpl as never)).status).toBe(400);
    expect((await forwardRpc(post('x'.repeat(70_000)), 'https://u.example', fetchImpl as never)).status).toBe(413);
  });
  it('does not leak the upstream URL when the provider cannot be reached', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('request to https://secret.example/v1/KEY failed'));
    const response = await forwardRpc(post(call('eth_call')), 'https://secret.example/v1/KEY', fetchImpl as never);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('secret.example');
  });
  it('limits how many requests one client can make a minute', () => {
    const results = Array.from({ length: 241 }, () => allowRequest('1.2.3.4', 1_000));
    expect(results.slice(0, 240).every(Boolean)).toBe(true);
    expect(results[240]).toBe(false);
    expect(allowRequest('1.2.3.4', 1_000 + 61_000)).toBe(true); // a new window
    expect(allowRequest('5.6.7.8', 1_000)).toBe(true); // another client
  });
  it('sets nosniff and an upstream AbortSignal timeout, and measures UTF-8 byte length', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 }));
    const ok = await forwardRpc(post(call('eth_chainId')), 'https://u.example', fetchImpl as never);
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(fetchImpl).toHaveBeenCalledWith('https://u.example', expect.objectContaining({ signal: expect.any(AbortSignal) }));

    // 25,000 4-byte emoji characters = 100,000 UTF-8 bytes (> 64 KiB) even though string length is 50,000 UTF-16 code units.
    const multiByteBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: ['😀'.repeat(25_000)] });
    expect((await forwardRpc(post(multiByteBody), 'https://u.example', fetchImpl as never)).status).toBe(413);
  });

  it('blocks unbounded eth_getLogs, enforces redirect: error, and ignores spoofed X-Forwarded-For unless TRUST_PROXY_HEADERS=true', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 }));
    expect((await forwardRpc(post(call('eth_getLogs')), 'https://u.example', fetchImpl as never)).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();

    await forwardRpc(post(call('eth_chainId')), 'https://u.example', fetchImpl as never);
    expect(fetchImpl).toHaveBeenCalledWith('https://u.example', expect.objectContaining({ redirect: 'error' }));

    const prev = process.env.TRUST_PROXY_HEADERS;
    try {
      delete process.env.TRUST_PROXY_HEADERS;
      expect(resolveClientKey(post(call('eth_chainId'), { 'x-forwarded-for': '198.51.100.77, 10.0.0.1' }))).toBe('local');
      process.env.TRUST_PROXY_HEADERS = 'true';
      expect(resolveClientKey(post(call('eth_chainId'), { 'x-forwarded-for': '198.51.100.77, 203.0.113.5', 'cf-connecting-ip': '198.51.100.99' }))).toBe('203.0.113.5');
      process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';
      expect(resolveClientKey(post(call('eth_chainId'), { 'x-forwarded-for': '198.51.100.77, 203.0.113.5', 'cf-connecting-ip': '198.51.100.99' }))).toBe('198.51.100.99');
    } finally {
      delete process.env.TRUSTED_CLIENT_IP_HEADER;
      if (prev === undefined) delete process.env.TRUST_PROXY_HEADERS;
      else process.env.TRUST_PROXY_HEADERS = prev;
    }
  });

  it('re-serializes JSON-RPC calls (blocking duplicate-key smuggling) and charges batch calls against rate limits', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{"jsonrpc":"2.0","id":1,"result":"0x1"}', { status: 200 }));
    const smuggled = '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","method":"eth_blockNumber","params":[]}';
    const res = await forwardRpc(post(smuggled), 'https://u.example', fetchImpl as never);
    expect(res.status).toBe(200);
    const forwardedBody = String((fetchImpl.mock.calls[0]?.[1] as { body?: string })?.body ?? '');
    expect(forwardedBody).not.toContain('eth_sendRawTransaction');
    expect(JSON.parse(forwardedBody)).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });

    // 12 batches of 20 calls = 240 calls (exhausts quota); the 13th batch must return 429.
    resetRateLimitForTests();
    const batch20 = Array.from({ length: 20 }, () => call('eth_chainId'));
    fetchImpl.mockImplementation(async () => new Response('[]', { status: 200 }));
    for (let i = 0; i < 12; i += 1) {
      expect((await forwardRpc(post(batch20), 'https://u.example', fetchImpl as never)).status).toBe(200);
    }
    expect((await forwardRpc(post(batch20), 'https://u.example', fetchImpl as never)).status).toBe(429);
  });
});
