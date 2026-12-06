import { allowLogoRequest, getLogo, parseLogoCid } from '@/lib/logo-proxy';
import { resolveClientKey } from '@/lib/rpc-proxy';

export const dynamic = 'force-dynamic';

const TEXT_SECURITY_HEADERS = { 'x-content-type-options': 'nosniff' } as const;

export async function GET(request: Request): Promise<Response> {
  const client = resolveClientKey(request);
  if (!allowLogoRequest(client)) return new Response('Too many requests', { status: 429, headers: TEXT_SECURITY_HEADERS });
  const cid = parseLogoCid(new URL(request.url).searchParams.get('c'));
  if (cid === null) return new Response('Invalid logo', { status: 400, headers: TEXT_SECURITY_HEADERS });
  const image = await getLogo(cid);
  if (image === null) {
    return new Response('Logo unavailable', {
      status: 404,
      headers: { 'cache-control': 'public, max-age=60', ...TEXT_SECURITY_HEADERS },
    });
  }
  // The CID names the content, so the answer never changes.
  return new Response(new Uint8Array(image), {
    headers: {
      'content-type': 'image/webp',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}
