import { DEFAULT_HEAVY_PER_MINUTE, heavyRoute } from '../security.js';
import type { FastifyInstance } from 'fastify';
import { isAddress } from 'viem';
import { decodeCursor } from '../cursor.js';
import { InvalidVolumeCursorError } from '../volumeCursor.js';
import { InvalidMetricCursorError, type LaunchSort, type SortDirection } from '../metricCursor.js';
import { VolumeRankingUnavailableError } from '../../market/launchVolume/state.js';
import { DEFAULT_RANGE, parseRange, rangeSpec, trimToRange } from '../../charts/ranges.js';
import { candle, curveDepthResponse, curveSummary, poolHistory, globalTransaction, launchDetail, launchSummary, pageSchema, trade, transaction } from '../schemas.js';
import type { ApiDeps, LaunchListQuery } from '../server.js';

const LIFECYCLE_STATUSES = new Set(['trading', 'swept', 'graduated', 'rescued']);
const MAX_SEARCH_LENGTH = 100;
const MAX_FILTER_ITEMS = 20;
const MAX_PG_INT = 2_147_483_647;

type RawQuery = Record<string, unknown>;
function singleString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

function chainId(value: string): number | null {
  const parsed = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_PG_INT ? parsed : null;
}

function listQuery(value: RawQuery): { limit: number; cursor?: string; chainId?: number; venue?: 'curve' } | null {
  const rawLimit = singleString(value.limit);
  const rawChainId = singleString(value.chainId);
  const rawCursor = singleString(value.cursor);
  const rawVenue = singleString(value.venue);
  if (rawLimit === null || rawChainId === null || rawCursor === null || rawVenue === null) return null;
  if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) return null;
  const requested = rawLimit === undefined ? 50 : Number(rawLimit);
  if (!Number.isSafeInteger(requested) || requested < 1) return null;
  const id = rawChainId === undefined ? undefined : chainId(rawChainId);
  if (id === null) return null;
  if (rawCursor) {
    try { decodeCursor(rawCursor); } catch { return null; }
  }
  if (rawVenue !== undefined && rawVenue !== 'curve') return null;
  return { limit: Math.min(requested, 100), ...(rawCursor ? { cursor: rawCursor } : {}), ...(id ? { chainId: id } : {}),
    ...(rawVenue === 'curve' ? { venue: 'curve' as const } : {}) };
}

function launchListQuery(value: RawQuery): LaunchListQuery | null {
  const rawLimit = singleString(value.limit);
  const rawChainId = singleString(value.chainId);
  const rawSearch = singleString(value.search);
  const rawStatus = singleString(value.status);
  const rawPlatform = singleString(value.platform);
  const rawSort = singleString(value.sort);
  const rawDirection = singleString(value.direction);
  const rawCursor = singleString(value.cursor);
  if (rawLimit === null || rawChainId === null || rawSearch === null || rawStatus === null
    || rawPlatform === null || rawSort === null || rawDirection === null || rawCursor === null) return null;
  if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) return null;
  const requested = rawLimit === undefined ? 50 : Number(rawLimit);
  if (!Number.isSafeInteger(requested) || requested < 1) return null;
  const ids = rawChainId?.split(',').map(chainId);
  if (ids && (ids.length === 0 || ids.length > MAX_FILTER_ITEMS || ids.some((id) => id === null))) return null;
  const id = ids?.length === 1 ? ids[0]! : ids as number[] | undefined;
  const search = rawSearch?.trim();
  if (search !== undefined && search.length > MAX_SEARCH_LENGTH) return null;
  if (rawStatus !== undefined && !LIFECYCLE_STATUSES.has(rawStatus)) return null;
  const platforms = rawPlatform?.split(',').map((item) => item.trim());
  if (platforms && (platforms.length === 0 || platforms.length > MAX_FILTER_ITEMS || platforms.some((item) => !item || item.length > 64))) return null;
  const platform = platforms?.length === 1 ? platforms[0] : platforms;
  const allowedSorts = new Set<LaunchSort>(['volume24hUsd', 'recent', 'fdvUsd', 'tvlUsd', 'change1h', 'change1d']);
  if (rawSort !== undefined && !allowedSorts.has(rawSort as LaunchSort)) return null;
  if (rawDirection !== undefined && rawDirection !== 'asc' && rawDirection !== 'desc') return null;
  const sort = rawSort as LaunchSort | undefined;
  const direction = rawDirection as SortDirection | undefined;
  // Only default recency uses the plain block/tx/log cursor. Volume uses a signed
  // cursor; the other metric sorts use an offset cursor, both validated in the store.
  if (rawCursor && (sort === undefined || sort === 'recent') && (direction === undefined || direction === 'asc')) {
    try { decodeCursor(rawCursor); } catch { return null; }
  }
  return {
    limit: Math.min(requested, 100), ...(rawCursor ? { cursor: rawCursor } : {}), ...(id ? { chainId: id } : {}),
    ...(search ? { search } : {}), ...(rawStatus ? { status: rawStatus } : {}), ...(platform ? { platform } : {}),
    ...(sort ? { sort } : {}), ...(direction ? { direction } : {}),
  };
}

function tokenParams(value: { chainId: string; tokenAddress: string }): { chainId: number; tokenAddress: string } | null {
  const id = chainId(value.chainId);
  if (id === null || !isAddress(value.tokenAddress)) return null;
  return { chainId: id, tokenAddress: value.tokenAddress.toLowerCase() };
}

export function registerLaunchRoutes(app: FastifyInstance, deps: ApiDeps): void {
  // Latest official trades across every launch (the Explore "Transactions" feed).
  app.get<{ Querystring: RawQuery }>('/v1/transactions', { schema: { response: { 200: pageSchema(globalTransaction) } } }, async (request, reply) => {
    // chainId may be one id or a comma-separated list, like /v1/launches.
    const rawChainId = singleString(request.query.chainId);
    if (rawChainId === null) return reply.code(400).send({ error: 'Invalid transaction query' });
    const ids = rawChainId?.split(',').map(chainId);
    if (ids && (ids.length === 0 || ids.length > MAX_FILTER_ITEMS || ids.some((id) => id === null))) {
      return reply.code(400).send({ error: 'Invalid transaction query' });
    }
    const query = listQuery({ ...request.query, chainId: undefined });
    if (!query) return reply.code(400).send({ error: 'Invalid transaction query' });
    if (ids) (query as { chainId?: number | number[] }).chainId = ids as number[];
    if (!deps.data.listAllTransactions) return reply.code(503).send({ error: 'Transactions feed unavailable' });
    return deps.data.listAllTransactions(query);
  });
  app.get<{ Querystring: RawQuery }>('/v1/launches', { schema: { response: { 200: pageSchema(launchSummary) } } }, async (request, reply) => {
    const query = launchListQuery(request.query);
    if (!query) return reply.code(400).send({ error: 'Invalid launch query' });
    try {
      const page = await deps.data.listLaunches(query);
      if (page.rankingAgeSeconds !== undefined) reply.header('X-Volume-Ranking-Age', String(page.rankingAgeSeconds));
      return page;
    } catch (error) {
      // The signed volume24hUsd cursor's format/tamper/expiry/sort-mismatch validation, and the
      // "pinned row no longer exists in the current ranking" case, both happen inside the store
      // (decodeVolumeCursor needs VOLUME_CURSOR_SECRET, not available to this route-level parser) —
      // either throws InvalidVolumeCursorError, which is the client's fault, never a 500
      // (final review, Important 2).
      if (error instanceof InvalidVolumeCursorError || error instanceof InvalidMetricCursorError) return reply.code(400).send({ error: 'Invalid cursor' });
      if (error instanceof VolumeRankingUnavailableError) {
        return reply.code(503).header('Retry-After', '30').send({ error: 'Launch volume ranking is temporarily unavailable' });
      }
      throw error;
    }
  });

  app.get<{ Params: { chainId: string; tokenAddress: string } }>('/v1/launches/:chainId/:tokenAddress',
    { schema: { response: { 200: launchDetail } } }, async (request, reply) => {
    const identity = tokenParams(request.params);
    if (!identity) return reply.code(404).send({ error: 'Launch not found' });
    const launch = await deps.data.getLaunch(identity.chainId, identity.tokenAddress);
    return launch ?? reply.code(404).send({ error: 'Launch not found' });
    });

  app.get<{ Params: { chainId: string; tokenAddress: string }; Querystring: RawQuery }>(
    '/v1/launches/:chainId/:tokenAddress/trades', { schema: { response: { 200: pageSchema(trade) } } }, async (request, reply) => {
      const identity = tokenParams(request.params);
      const query = listQuery(request.query);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      if (!query) return reply.code(400).send({ error: 'Invalid trade query' });
      return deps.data.listTrades(identity.chainId, identity.tokenAddress, query);
    },
  );

  app.get<{ Params: { chainId: string; tokenAddress: string }; Querystring: RawQuery }>(
    '/v1/launches/:chainId/:tokenAddress/transactions', { schema: { response: { 200: pageSchema(transaction) } } }, async (request, reply) => {
      const identity = tokenParams(request.params);
      const query = listQuery(request.query);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      if (!query) return reply.code(400).send({ error: 'Invalid transaction query' });
      return deps.data.listTransactions(identity.chainId, identity.tokenAddress, query);
    },
  );

  app.get<{ Params: { chainId: string; tokenAddress: string }; Querystring: RawQuery }>(
    '/v1/launches/:chainId/:tokenAddress/history', { schema: { response: { 200: poolHistory } } }, async (request, reply) => {
      const identity = tokenParams(request.params);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      const rawRange = singleString(request.query.range);
      const rawVenue = singleString(request.query.venue);
      if (rawRange === null) return reply.code(400).send({ error: 'Invalid history range' });
      if (rawVenue === null) return reply.code(400).send({ error: 'Invalid venue' });
      const range = rawRange === undefined ? DEFAULT_RANGE : parseRange(rawRange);
      if (!range) return reply.code(400).send({ error: 'Invalid history range' });
      const spec = rangeSpec(range);
      if (rawVenue !== undefined && rawVenue !== 'curve') return reply.code(400).send({ error: 'Invalid venue' });
      if (!deps.data.listLaunchHistory) { reply.code(503); return { error: 'History unavailable' }; }
      const history = await deps.data.listLaunchHistory(identity.chainId, identity.tokenAddress, { intervalSeconds: spec.intervalSeconds, buckets: spec.buckets, ...(rawVenue === 'curve' ? { venueKind: 'curve' } : {}) });
      if (!history) return reply.code(404).send({ error: 'Launch not found' });
      return history;
    },
  );

  app.get<{ Params: { chainId: string; tokenAddress: string } }>(
    '/v1/launches/:chainId/:tokenAddress/curve/depth', { schema: { response: { 200: curveDepthResponse } }, ...heavyRoute(deps.security?.heavyPerMinute ?? DEFAULT_HEAVY_PER_MINUTE) }, async (request, reply) => {
      const identity = tokenParams(request.params);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      if (!deps.data.getCurveDepth) { reply.code(503); return { error: 'Curve depth unavailable' }; }
      const depth = await deps.data.getCurveDepth(identity.chainId, identity.tokenAddress);
      return depth ?? reply.code(404).send({ error: 'No bonding-curve venue for this launch' });
    },
  );

  app.get<{ Params: { chainId: string; tokenAddress: string } }>(
    '/v1/launches/:chainId/:tokenAddress/curve', { schema: { response: { 200: curveSummary } } }, async (request, reply) => {
      const identity = tokenParams(request.params);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      if (!deps.data.getCurveSummary) { reply.code(503); return { error: 'Curve summary unavailable' }; }
      const summary = await deps.data.getCurveSummary(identity.chainId, identity.tokenAddress);
      return summary ?? reply.code(404).send({ error: 'No bonding-curve venue for this launch' });
    },
  );

  app.get<{ Params: { chainId: string; tokenAddress: string }; Querystring: RawQuery }>(
    '/v1/launches/:chainId/:tokenAddress/candles', { schema: { response: { 200: { type: 'object', properties: { items: { type: 'array', items: candle }, complete: { type: 'boolean' } } } } } }, async (request, reply) => {
      const identity = tokenParams(request.params);
      const rawRange = singleString(request.query.range);
      const rawInterval = singleString(request.query.intervalSeconds);
      const rawBefore = singleString(request.query.before);
      const rawCurrency = singleString(request.query.currency);
      const rawVenue = singleString(request.query.venue);
      if (!identity) return reply.code(404).send({ error: 'Launch not found' });
      if (rawRange === null) return reply.code(400).send({ error: 'Invalid candle range' });
      const range = rawRange === undefined ? null : parseRange(rawRange);
      if (rawRange !== undefined && !range) return reply.code(400).send({ error: 'Invalid candle range' });
      if (rawInterval === null || (rawInterval !== undefined && !/^\d+$/.test(rawInterval))) return reply.code(400).send({ error: 'Invalid candle interval' });
      const interval = range ? rangeSpec(range).intervalSeconds : rawInterval === undefined ? 60 : Number(rawInterval);
      if (![60, 300, 900, 3600, 14400, 86400].includes(interval)) return reply.code(400).send({ error: 'Invalid candle interval' });
      if (rawBefore === null) return reply.code(400).send({ error: 'Invalid candle boundary' });
      const before = rawBefore === undefined ? undefined : Number(rawBefore);
      if (before !== undefined && (!/^\d+$/.test(rawBefore!) || !Number.isSafeInteger(before) || before < 1 || before > MAX_PG_INT)) {
        return reply.code(400).send({ error: 'Invalid candle boundary' });
      }
      if (rawCurrency === null) return reply.code(400).send({ error: 'Invalid candle currency' });
      const currency = rawCurrency ?? 'quote';
      if (currency !== 'quote' && currency !== 'usd') return reply.code(400).send({ error: 'Invalid candle currency' });
      // USD candles are stored for the five range buckets only; the legacy 15-minute size is not carried over.
      if (currency === 'usd' && interval === 900) return reply.code(400).send({ error: 'Invalid candle interval' });
      if (rawVenue === null || (rawVenue !== undefined && rawVenue !== 'curve')) return reply.code(400).send({ error: 'Invalid venue' });
      // USD candles come from the launch-wide cache, which has no venue dimension.
      if (rawVenue !== undefined && currency === 'usd') return reply.code(400).send({ error: 'USD candles are not available per venue' });
      const page = currency === 'usd'
        ? await deps.data.listUsdCandles(identity.chainId, identity.tokenAddress, interval, before)
        : await deps.data.listCandles(identity.chainId, identity.tokenAddress, interval, before, rawVenue === 'curve' ? 'curve' : undefined);
      const items = range ? trimToRange(page.items as readonly { bucketStart: number }[], range, Math.floor(Date.now() / 1000)) as unknown as typeof page.items : page.items;
      return { ...page, items };
    },
  );
}
