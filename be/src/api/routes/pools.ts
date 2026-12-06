import { DEFAULT_HEAVY_PER_MINUTE, heavyRoute } from '../security.js';
import type { FastifyInstance } from 'fastify';
import { isAddress } from 'viem';
import { DEFAULT_RANGE, parseRange, rangeSpec, trimToRange } from '../../charts/ranges.js';
import type { PoolKey } from '../../pools/stats.js';
import { pageSchema, poolCandle, poolHistory, poolLiquidity, poolPage, poolSummary, poolTrade } from '../schemas.js';
import type { ApiDeps } from '../server.js';

const poolIdPattern = /^0x[0-9a-fA-F]{64}$/;
const MAX_PG_INT = 2_147_483_647;
type RawQuery = Record<string, unknown>;
function singleString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}
function chain(value: string): number | null {
  const parsed = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PG_INT ? parsed : null;
}
function key(params: { chainId: string; protocol: string; poolId: string }): PoolKey | null {
  const chainId = chain(params.chainId);
  if (chainId === null || !['uniswap_v4', 'uniswap_v3', 'uniswap_v2'].includes(params.protocol)) return null;
  if (params.protocol === 'uniswap_v4' ? !poolIdPattern.test(params.poolId) : !isAddress(params.poolId)) return null;
  return { chainId, protocol: params.protocol as PoolKey['protocol'], poolId: params.poolId.toLowerCase() };
}
function token(value: string | undefined): string | null {
  return value && isAddress(value) ? value.toLowerCase() : null;
}
function listQuery(value: RawQuery, tokenAddress?: string) {
  const rawLimit = singleString(value.limit);
  const rawChainId = singleString(value.chainId);
  const rawTokenAddress = singleString(value.tokenAddress);
  const rawProtocol = singleString(value.protocol);
  const rawSort = singleString(value.sort);
  const rawCursor = singleString(value.cursor);
  const rawHideHighFee = singleString(value.hideHighFee);
  if (rawLimit === null || rawChainId === null || rawTokenAddress === null || rawProtocol === null
    || rawSort === null || rawCursor === null || rawHideHighFee === null) return null;
  if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) return null;
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
  const chainId = rawChainId === undefined ? undefined : chain(rawChainId);
  if (!Number.isSafeInteger(limit) || limit < 1 || chainId === null
    || (rawTokenAddress !== undefined && !token(rawTokenAddress))) return null;
  if (rawProtocol !== undefined && !['uniswap_v4', 'uniswap_v3', 'uniswap_v2'].includes(rawProtocol)) return null;
  if (rawSort !== undefined && !['tvlUsd', 'recent'].includes(rawSort)) return null;
  return { limit: Math.min(limit, 100), ...(chainId ? { chainId } : {}),
    ...(rawCursor ? { cursor: rawCursor } : {}),
    ...(rawProtocol ? { protocol: rawProtocol as PoolKey['protocol'] } : {}),
    ...(rawSort ? { sort: rawSort as 'tvlUsd' | 'recent' } : {}),
    ...(rawHideHighFee === 'true' ? { hideHighFee: true } : {}),
    ...((tokenAddress ?? rawTokenAddress) ? { tokenAddress: token(tokenAddress ?? rawTokenAddress)! } : {}) };
}
function unavailable(reply: { code(n: number): { send(value: object): unknown } }) {
  return reply.code(503).send({ error: 'Pool source unavailable' });
}

export function registerPoolRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get<{ Querystring: RawQuery }>('/v1/pools',
    { schema: { response: { 200: poolPage } } }, async (request, reply) => {
      const query = listQuery(request.query);
      if (!query) return reply.code(400).send({ error: 'Invalid pool query' });
      if (!deps.pools) return unavailable(reply);
      try { return await deps.pools.listPools(query); }
      catch (error) { if (error instanceof Error && ['Invalid pool cursor', 'Unsupported pool protocol'].includes(error.message))
        return reply.code(400).send({ error: error.message }); throw error; }
    });
  app.get<{ Params: { chainId: string; tokenAddress: string }; Querystring: RawQuery }>(
    '/v1/launches/:chainId/:tokenAddress/pools', { schema: { response: { 200: poolPage } } }, async (request, reply) => {
      const chainId = chain(request.params.chainId);
      const address = token(request.params.tokenAddress);
      if (chainId === null || !address) return reply.code(404).send({ error: 'Launch not found' });
      const launch = await deps.data.getLaunch(chainId, address);
      if (!launch) return reply.code(404).send({ error: 'Launch not found' });
      const query = listQuery(request.query, address);
      const rawExcludeOfficial = singleString(request.query.excludeOfficial);
      if (!query || rawExcludeOfficial === null) return reply.code(400).send({ error: 'Invalid pool query' });
      if (!deps.pools) return unavailable(reply);
      const excludeOfficial = rawExcludeOfficial === 'true' ? { excludeOfficial: true } : {};
      try { return await deps.pools.listPools({ ...query, chainId, tokenAddress: address, ...excludeOfficial }); }
      catch (error) { if (error instanceof Error && ['Invalid pool cursor', 'Unsupported pool protocol'].includes(error.message))
        return reply.code(400).send({ error: error.message }); throw error; }
    });
  type Params = { chainId: string; protocol: string; poolId: string };
  type Query = RawQuery;
  app.get<{ Params: Params; Querystring: Query }>('/v1/pools/:chainId/:protocol/:poolId',
    { schema: { response: { 200: poolSummary } } }, async (request, reply) => {
      const identity = key(request.params);
      if (!identity) return reply.code(404).send({ error: 'Pool not found' });
      const rawDisplayed = singleString(request.query.displayedToken);
      if (rawDisplayed === null) return reply.code(400).send({ error: 'Invalid displayed token' });
      const displayed = rawDisplayed === undefined ? undefined : token(rawDisplayed);
      if (displayed === null) return reply.code(400).send({ error: 'Invalid displayed token' });
      if (!deps.pools) return unavailable(reply);
      return await deps.pools.getPool(identity, displayed) ?? reply.code(404).send({ error: 'Pool not found' });
    });
  app.get<{ Params: Params; Querystring: Query }>('/v1/pools/:chainId/:protocol/:poolId/trades',
    { schema: { response: { 200: pageSchema(poolTrade) } } }, async (request, reply) => {
      const identity = key(request.params);
      if (!identity) return reply.code(404).send({ error: 'Pool not found' });
      if (!deps.pools) return unavailable(reply);
      const rawDisplayed = singleString(request.query.displayedToken);
      const rawLimit = singleString(request.query.limit);
      const rawCursor = singleString(request.query.cursor);
      if (rawDisplayed === null || rawLimit === null || rawCursor === null) return reply.code(400).send({ error: 'Invalid trade query' });
      const displayedToken = await deps.pools.resolvePoolSide(identity,
        rawDisplayed ? token(rawDisplayed) ?? '' : undefined);
      if (!displayedToken) return reply.code(404).send({ error: 'Pool not found' });
      if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) return reply.code(400).send({ error: 'Invalid trade limit' });
      const limit = rawLimit === undefined ? 50 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1) return reply.code(400).send({ error: 'Invalid trade limit' });
      try { return await deps.pools.listPoolTrades(identity, displayedToken,
        { limit: Math.min(limit, 100), ...(rawCursor ? { cursor: rawCursor } : {}) }); }
      catch (error) { if (error instanceof Error && error.message === 'Invalid pool trade cursor') return reply.code(400).send({ error: 'Invalid cursor' }); throw error; }
    });
  app.get<{ Params: Params; Querystring: Query }>('/v1/pools/:chainId/:protocol/:poolId/history',
    { schema: { response: { 200: poolHistory } } }, async (request, reply) => {
      const identity = key(request.params);
      if (!identity) return reply.code(404).send({ error: 'Pool not found' });
      const rawRange = singleString(request.query.range);
      if (rawRange === null) return reply.code(400).send({ error: 'Invalid history range' });
      const range = rawRange === undefined ? DEFAULT_RANGE : parseRange(rawRange);
      if (!range) return reply.code(400).send({ error: 'Invalid history range' });
      if (!deps.pools?.listPoolHistory) return unavailable(reply);
      const { intervalSeconds, buckets } = rangeSpec(range);
      const window = { intervalSeconds, buckets };
      try { return await deps.pools.listPoolHistory(identity, window); }
      catch (error) { if (error instanceof Error && error.message === 'Pool not found') return reply.code(404).send({ error: 'Pool not found' }); throw error; }
    });
  app.get<{ Params: Params }>('/v1/pools/:chainId/:protocol/:poolId/liquidity',
    { schema: { response: { 200: poolLiquidity } }, ...heavyRoute(deps.security?.heavyPerMinute ?? DEFAULT_HEAVY_PER_MINUTE) }, async (request, reply) => {
      const identity = key(request.params);
      if (!identity || identity.protocol === 'uniswap_v2') return reply.code(404).send({ error: 'Pool not found' });
      if (!deps.pools?.getPoolLiquidity) return unavailable(reply);
      const answer = await deps.pools.getPoolLiquidity(identity);
      return answer ?? reply.code(404).send({ error: 'Pool not found' });
    });
  app.get<{ Params: Params; Querystring: Query }>('/v1/pools/:chainId/:protocol/:poolId/candles',
    { schema: { response: { 200: { type: 'object', properties: { items: { type: 'array', items: poolCandle }, complete: { type: 'boolean' } } } } } },
    async (request, reply) => {
      const identity = key(request.params);
      if (!identity) return reply.code(404).send({ error: 'Pool not found' });
      if (!deps.pools) return unavailable(reply);
      const rawDisplayed = singleString(request.query.displayedToken);
      const rawRange = singleString(request.query.range);
      const rawInterval = singleString(request.query.intervalSeconds);
      const rawBefore = singleString(request.query.before);
      if (rawDisplayed === null || rawRange === null || rawInterval === null || rawBefore === null) {
        return reply.code(400).send({ error: 'Invalid candle query' });
      }
      const displayedToken = await deps.pools.resolvePoolSide(identity,
        rawDisplayed ? token(rawDisplayed) ?? '' : undefined);
      if (!displayedToken) return reply.code(404).send({ error: 'Pool not found' });
      const range = rawRange === undefined ? null : parseRange(rawRange);
      if (rawRange !== undefined && !range) return reply.code(400).send({ error: 'Invalid candle range' });
      if (rawInterval !== undefined && !/^\d+$/.test(rawInterval)) return reply.code(400).send({ error: 'Invalid candle query' });
      const interval = range ? rangeSpec(range).intervalSeconds : rawInterval === undefined ? 60 : Number(rawInterval);
      const before = rawBefore === undefined ? undefined : Number(rawBefore);
      if (![60, 300, 900, 3600, 14400, 86400].includes(interval)
        || (before !== undefined && (!/^\d+$/.test(rawBefore!) || !Number.isSafeInteger(before) || before < 1 || before > MAX_PG_INT))) {
        return reply.code(400).send({ error: 'Invalid candle query' });
      }
      const page = await deps.pools.listPoolCandles(identity, displayedToken, interval, before);
      return range ? { ...page, items: trimToRange(page.items, range, Math.floor(Date.now() / 1000)) } : page;
    });
}
