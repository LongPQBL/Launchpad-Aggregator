import { DEFAULT_HEAVY_PER_MINUTE, heavyRoute } from '../security.js';
import type { FastifyInstance } from 'fastify';
import { isAddress } from 'viem';
import { walletPositions } from '../schemas.js';
import type { ApiDeps } from '../server.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_PG_INT = 2_147_483_647;

function singleString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

export function registerWalletRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get<{ Params: { address: string }; Querystring: Record<string, unknown> }>('/v1/wallets/:address/positions',
    { schema: { response: { 200: walletPositions } }, ...heavyRoute(deps.security?.heavyPerMinute ?? DEFAULT_HEAVY_PER_MINUTE) }, async (request, reply) => {
      const rawChainId = singleString(request.query.chainId);
      const rawLimit = singleString(request.query.limit);
      if (rawChainId === null || rawLimit === null
        || (rawChainId !== undefined && !/^\d+$/.test(rawChainId))
        || (rawLimit !== undefined && !/^\d+$/.test(rawLimit))) {
        return reply.code(400).send({ error: 'Invalid wallet query' });
      }
      const chainId = rawChainId === undefined ? undefined : Number(rawChainId);
      const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
      if (!isAddress(request.params.address) || !Number.isSafeInteger(limit) || limit < 1
        || (chainId !== undefined && (!Number.isSafeInteger(chainId) || chainId < 1 || chainId > MAX_PG_INT))) {
        return reply.code(400).send({ error: 'Invalid wallet query' });
      }
      if (!deps.wallets) return reply.code(503).send({ error: 'Wallet positions unavailable' });
      return deps.wallets.listPositions(chainId, request.params.address, Math.min(limit, MAX_LIMIT));
    });
}
