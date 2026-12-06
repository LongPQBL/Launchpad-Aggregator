import type { FastifyInstance } from 'fastify';
import type { ApiEventBus } from '../events.js';
import type { SecurityOptions } from '../security.js';

const MAX_STREAMS = 500;
const MAX_STREAMS_PER_IP = 10;
const HEARTBEAT_MS = 25_000;
const MAX_SSE_BACKPRESSURE_BYTES = 64 * 1024;

export function registerEventsRoute(app: FastifyInstance, events: ApiEventBus, security: SecurityOptions = {}): { openStreams: () => number } {
  const limits = { total: security.maxEventStreams ?? MAX_STREAMS, perIp: security.maxEventStreamsPerIp ?? MAX_STREAMS_PER_IP };
  const perIp = new Map<string, number>();
  let open = 0;
  app.get('/v1/events', (request, reply) => {
    // Each stream holds a socket for as long as the client wants; without a cap one host could exhaust them.
    const ip = request.ip;
    if (open >= limits.total || (perIp.get(ip) ?? 0) >= limits.perIp) {
      return reply.code(429).send({ error: 'Too many open event streams' });
    }
    open += 1;
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    let released = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const release = () => {
      if (released) return;
      released = true;
      if (heartbeat !== null) clearInterval(heartbeat);
      unsubscribe?.();
      open -= 1;
      const remaining = (perIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) perIp.delete(ip); else perIp.set(ip, remaining);
    };
    try {
      reply.hijack();
      // reply.hijack() bypasses Fastify's onSend pipeline (including @fastify/cors), so headers
      // it already computed via getHeaders() must be copied onto the raw response by hand.
      const corsHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(reply.getHeaders())) {
        if (typeof value === 'string') corsHeaders[key] = value;
      }
      reply.raw.writeHead(200, {
        ...corsHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });
    } catch {
      release();
      return;
    }
    const writeRaw = (chunk: string): void => {
      if (released || reply.raw.destroyed || reply.raw.writableEnded) {
        release();
        return;
      }
      if (reply.raw.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        release();
        reply.raw.destroy();
        return;
      }
      try {
        reply.raw.write(chunk);
      } catch {
        release();
      }
    };
    request.raw.on('close', release);
    reply.raw.on('close', release);
    reply.raw.on('error', release);
    writeRaw(': connected\n\n');
    if (released) return;
    unsubscribe = events.subscribe((event) => {
      const { id, type, ...resource } = event;
      writeRaw(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(resource)}\n\n`);
    });
    // A comment line keeps proxies from dropping an idle stream and lets a dead peer surface as a write error.
    heartbeat = setInterval(() => { writeRaw(': ping\n\n'); }, HEARTBEAT_MS);
  });
  return { openStreams: () => open };
}
