import type { FastifyInstance } from 'fastify';
import { searchResults } from '../schemas.js';
import { MIN_SEARCH_LENGTH } from '../searchStore.js';
import type { ApiDeps } from '../server.js';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const MAX_QUERY_LENGTH = 100;
const MAX_CHAINS = 20;
const MAX_OFFSET = 1_000;
const MAX_PG_INT = 2_147_483_647;

function singleString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

export function registerSearchRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get<{ Querystring: Record<string, unknown> }>('/v1/search', { schema: { response: { 200: searchResults } } }, async (request, reply) => {
    const rawQ = singleString(request.query.q);
    const rawChainId = singleString(request.query.chainId);
    const rawLimit = singleString(request.query.limit);
    const rawOffset = singleString(request.query.offset);
    if (rawQ === null || rawChainId === null || rawLimit === null || rawOffset === null) {
      return reply.code(400).send({ error: 'Invalid search query' });
    }
    const query = rawQ?.trim() ?? '';
    const chainParts = rawChainId === undefined ? undefined : rawChainId.split(',');
    const chains = chainParts === undefined ? undefined : chainParts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
    if ((rawLimit !== undefined && !/^\d+$/.test(rawLimit)) || (rawOffset !== undefined && !/^\d+$/.test(rawOffset))) {
      return reply.code(400).send({ error: 'Invalid search query' });
    }
    const requested = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (query.length < MIN_SEARCH_LENGTH || query.length > MAX_QUERY_LENGTH || !Number.isSafeInteger(requested) || requested < 1
      || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET
      || (chains !== undefined && (chains.length === 0 || chains.length > MAX_CHAINS || chains.some((id) => !Number.isSafeInteger(id) || id < 1 || id > MAX_PG_INT)))) {
      return reply.code(400).send({ error: 'Invalid search query' });
    }
    if (!deps.search) return reply.code(503).send({ error: 'Search unavailable' });
    return deps.search.search(query, Math.min(requested, MAX_LIMIT), chains, offset);
  });
}
