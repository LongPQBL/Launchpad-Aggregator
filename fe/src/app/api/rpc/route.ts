import { DEFAULT_CHAIN_ID, getRpcUpstreamForChain } from '@/api/chains';
import { forwardRpc } from '@/lib/rpc-proxy';

export const dynamic = 'force-dynamic';

function parseRequestedChainId(request: Request): number | null {
  try {
    const raw = new URL(request.url).searchParams.get('chainId');
    if (raw === null || raw === '') return DEFAULT_CHAIN_ID;
    if (!/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return DEFAULT_CHAIN_ID;
  }
}

export function POST(request: Request): Promise<Response> {
  const chainId = parseRequestedChainId(request);
  const upstream = chainId === null ? undefined : getRpcUpstreamForChain(chainId, process.env);
  if (!upstream) {
    return Promise.resolve(
      Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unsupported chain' } },
        { status: 400, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } },
      ),
    );
  }
  return forwardRpc(request, upstream);
}
