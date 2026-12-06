// The browser reads the chain through this app's own /api/rpc, so the RPC provider's URL (which carries an API key) stays on the server.
// Only read methods are forwarded: a wallet signs and sends its own transactions through its own provider.
const ALLOWED_METHODS = new Set([
  'eth_chainId', 'net_version', 'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory',
  'eth_getBalance', 'eth_getCode', 'eth_getStorageAt', 'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt',
  'eth_getBlockByNumber', 'eth_getBlockByHash',
  // A simulation changes no state; the transfer-fee check of the trade panel measures a token with it.
  'eth_simulateV1', 'eth_createAccessList',
]);
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_BATCH = 20;
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 240;
const MAX_TRACKED_CLIENTS = 10_000;
const MAX_CLIENT_KEY_LENGTH = 128;
const UPSTREAM_TIMEOUT_MS = 15_000;
export const DEFAULT_UPSTREAM = 'https://rpc.mainnet.chain.robinhood.com';

const hits = new Map<string, { count: number; resetAt: number }>();

/** At most 240 JSON-RPC calls a minute per client (batches charge `calls.length` tokens to prevent amplification). */
export function allowRequest(client: string, now = Date.now(), cost = 1): boolean {
  const charge = Math.max(1, Math.trunc(cost));
  const key = client.slice(0, MAX_CLIENT_KEY_LENGTH);
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.delete(key);
    if (hits.size >= MAX_TRACKED_CLIENTS) {
      for (const [k, value] of hits) if (value.resetAt <= now) hits.delete(k);
    }
    while (hits.size >= MAX_TRACKED_CLIENTS) {
      const oldest = hits.keys().next().value;
      if (oldest === undefined) break;
      hits.delete(oldest);
    }
    if (charge > MAX_REQUESTS_PER_WINDOW) return false;
    hits.set(key, { count: charge, resetAt: now + WINDOW_MS });
    return true;
  }
  if (entry.count + charge > MAX_REQUESTS_PER_WINDOW) return false;
  entry.count += charge;
  return true;
}

export function resetRateLimitForTests(): void { hits.clear(); }

function jsonError(status: number, message: string): Response {
  return Response.json(
    { jsonrpc: '2.0', id: null, error: { code: -32000, message } },
    { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } },
  );
}

interface SanitizedRpcCall {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: unknown;
}

/** Strictly rebuilds an allowlisted JSON-RPC 2.0 object to prevent duplicate-key JSON smuggling. */
function sanitizeCall(call: unknown): SanitizedRpcCall | null {
  if (typeof call !== 'object' || call === null || Array.isArray(call)) return null;
  const record = call as Record<string, unknown>;
  if (typeof record.method !== 'string' || !ALLOWED_METHODS.has(record.method)) return null;
  const id = record.id === undefined ? null : record.id;
  if (id !== null && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return null;
  if (record.params !== undefined && !Array.isArray(record.params) && (typeof record.params !== 'object' || record.params === null)) {
    return null;
  }
  return record.params === undefined
    ? { jsonrpc: '2.0', id, method: record.method }
    : { jsonrpc: '2.0', id, method: record.method, params: record.params };
}

class PayloadTooLargeError extends Error {}

async function readBoundedText(source: Request | Response, maxBytes: number): Promise<string> {
  if (!source.body) {
    const text = await source.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new PayloadTooLargeError();
    return text;
  }
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

export function resolveClientKey(request: Request): string {
  // Only trust a SINGLE explicitly configured proxy header to prevent spoofing unstripped headers
  // (e.g. an attacker injecting CF-Connecting-IP when deployed behind Nginx).
  const explicitHeader = process.env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase();
  const headerName = explicitHeader || (process.env.TRUST_PROXY_HEADERS === 'true' ? 'x-forwarded-for' : '');
  if (!headerName) return 'local';
  const raw = request.headers.get(headerName);
  if (!raw) return 'local';
  if (headerName === 'x-forwarded-for') {
    const hops = raw.split(',').map((item) => item.trim()).filter(Boolean);
    return hops.length > 0 ? hops[hops.length - 1]! : 'local';
  }
  const trimmed = raw.trim();
  return trimmed || 'local';
}

export async function forwardRpc(request: Request, upstream: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const client = resolveClientKey(request);
  if (!allowRequest(client, Date.now(), 1)) return jsonError(429, 'Too many requests');
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return jsonError(413, 'Request too large');
  let text: string;
  try {
    text = await readBoundedText(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return jsonError(413, 'Request too large');
    return jsonError(400, 'Invalid request body');
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { return jsonError(400, 'Invalid JSON'); }
  const rawCalls = Array.isArray(body) ? body : [body];
  if (rawCalls.length === 0 || rawCalls.length > MAX_BATCH) return jsonError(400, 'Invalid batch');
  // Charge the remaining batch calls so a 20-call batch cannot bypass the 240 calls/min quota by 20x.
  if (rawCalls.length > 1 && !allowRequest(client, Date.now(), rawCalls.length - 1)) {
    return jsonError(429, 'Too many requests');
  }
  const sanitized: SanitizedRpcCall[] = [];
  for (const item of rawCalls) {
    const clean = sanitizeCall(item);
    if (!clean) return jsonError(403, 'Method not allowed');
    sanitized.push(clean);
  }
  const forwardBody = JSON.stringify(Array.isArray(body) ? sanitized : sanitized[0]);
  try {
    const response = await fetchImpl(upstream, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: forwardBody,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      return jsonError(429, 'RPC provider rate limited');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return jsonError(502, 'RPC provider unreachable');
    }
    const declaredResp = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declaredResp) && declaredResp > MAX_UPSTREAM_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      return jsonError(502, 'RPC response too large');
    }
    const responseText = await readBoundedText(response, MAX_UPSTREAM_RESPONSE_BYTES);
    return new Response(responseText, {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return jsonError(502, 'RPC response too large');
    // Never echo the upstream error: viem and fetch put the full URL, key included, in their messages.
    return jsonError(502, 'RPC provider unreachable');
  }
}
