import { decodeEventLog, parseAbi, parseAbiItem, type AbiEvent, type Address } from 'viem';
import type { Pool } from 'pg';
import { upsertPriceRounds, type PriceRound } from './priceRounds.js';
import { MAX_PRICE_AGE_SECONDS } from './tradeValuation.js';

export interface BackfillRpcClient {
  getBlockNumber(): Promise<bigint>;
  getBlock(parameters: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  getLogs(parameters: { address: Address; fromBlock: bigint; toBlock: bigint; event: AbiEvent }): Promise<readonly {
    blockNumber: bigint; logIndex: number; data: `0x${string}`; topics: readonly `0x${string}`[];
  }[]>;
  readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  multicall?(parameters: {
    contracts: readonly { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[];
    allowFailure?: boolean;
  }): Promise<readonly unknown[]>;
}

const answerUpdatedEvent = parseAbiItem('event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)');
const decimalsAbi = parseAbi(['function decimals() view returns (uint8)']);
const aggregatorAbi = parseAbi(['function aggregator() view returns (address)']);
const roundDataAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function getRoundData(uint80 _roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

// A real Robinhood Chain RPC provider rejected a 10,000-block eth_getLogs request with this exact
// limit (CLAUDE.md, verified live) — a single unchunked call across a wide range (this function's
// own 24h MAX_PRICE_AGE_SECONDS lookback alone can span far more than 2,000 blocks) would simply
// fail against that provider (final review, Important 5).
const MAX_LOG_RANGE_BLOCKS = 2000n;
// Only engage Chainlink getRoundData() fast-path on wide real-chain windows (> 20k blocks, e.g. 24h on Robinhood = ~345k blocks).
const ROUND_WALK_THRESHOLD_BLOCKS = 20_000n;
const ROUND_WALK_BATCH_SIZE = 32;
const ROUND_WALK_MAX_BATCHES = 64;
const CHUNK_PACE_MS = 120;

async function getLogsChunked(
  client: BackfillRpcClient, address: Address, fromBlock: bigint, toBlock: bigint, event: AbiEvent,
): Promise<Awaited<ReturnType<BackfillRpcClient['getLogs']>>> {
  const chunks: Awaited<ReturnType<BackfillRpcClient['getLogs']>>[] = [];
  let first = true;
  for (let chunkStart = fromBlock; chunkStart <= toBlock; chunkStart += MAX_LOG_RANGE_BLOCKS) {
    if (!first && toBlock - fromBlock > ROUND_WALK_THRESHOLD_BLOCKS) {
      await new Promise((resolve) => setTimeout(resolve, CHUNK_PACE_MS));
    }
    first = false;
    const chunkEnd = chunkStart + MAX_LOG_RANGE_BLOCKS - 1n > toBlock ? toBlock : chunkStart + MAX_LOG_RANGE_BLOCKS - 1n;
    chunks.push(await client.getLogs({ address, fromBlock: chunkStart, toBlock: chunkEnd, event }));
  }
  return chunks.flat();
}

// Bracketed binary search for block numbers at unix-second bounds. Uses a local linear estimate
// from head on wide chains so locating a recent timestamp takes ~5-10 RPC calls instead of log2(130M) = 27.
async function blockAtOrAfter(
  client: BackfillRpcClient, targetSeconds: number, head: bigint,
  anchor?: { headTs: number; blocksPerSec: number },
): Promise<bigint> {
  if (head <= 0n) return 0n;
  let low = 0n;
  let high = head;
  if (anchor && anchor.blocksPerSec > 0 && targetSeconds <= anchor.headTs) {
    const deltaSecs = anchor.headTs - targetSeconds;
    const estDelta = BigInt(Math.round(deltaSecs * anchor.blocksPerSec));
    const est = estDelta >= head ? 0n : head - estDelta;
    let margin = 2048n;
    let lo = est > margin ? est - margin : 0n;
    let hi = est + margin < head ? est + margin : head;
    const loTs = Number((await client.getBlock({ blockNumber: lo })).timestamp);
    if (loTs < targetSeconds) {
      low = lo;
      const hiTs = Number((await client.getBlock({ blockNumber: hi })).timestamp);
      if (hiTs >= targetSeconds) high = hi;
      else {
        while (hi < head) {
          margin *= 4n;
          low = hi;
          hi = hi + margin < head ? hi + margin : head;
          if (Number((await client.getBlock({ blockNumber: hi })).timestamp) >= targetSeconds) {
            high = hi;
            break;
          }
        }
      }
    } else {
      high = lo;
      while (lo > 0n) {
        margin *= 4n;
        high = lo;
        lo = lo > margin ? lo - margin : 0n;
        if (Number((await client.getBlock({ blockNumber: lo })).timestamp) < targetSeconds) {
          low = lo;
          break;
        }
      }
    }
  }
  while (low < high) {
    const mid = (low + high) / 2n;
    const block = await client.getBlock({ blockNumber: mid });
    if (Number(block.timestamp) < targetSeconds) low = mid + 1n; else high = mid;
  }
  return low;
}

function decodeAnswerUpdatedLogs(
  logs: Awaited<ReturnType<BackfillRpcClient['getLogs']>>, aggregatorAddress: Address, decimalsResult: number,
): PriceRound[] {
  return logs.map((log) => {
    const decoded = decodeEventLog({ abi: [answerUpdatedEvent], data: log.data, topics: [...log.topics] as [`0x${string}`, ...`0x${string}`[]], strict: true });
    if (decoded.args.current <= 0n) throw new Error(`Invalid (non-positive) Chainlink answer for aggregator ${aggregatorAddress}`);
    return {
      roundId: decoded.args.roundId, answerRaw: decoded.args.current, decimals: decimalsResult,
      startedAt: Number(decoded.args.updatedAt), updatedAt: Number(decoded.args.updatedAt),
      blockNumber: log.blockNumber, logIndex: log.logIndex,
    };
  });
}

function mergeBlockWindows(windows: { from: bigint; to: bigint }[], head: bigint): { from: bigint; to: bigint }[] {
  if (windows.length === 0) return [];
  const sorted = windows
    .map((w) => ({ from: w.from < 0n ? 0n : w.from, to: w.to > head ? head : w.to }))
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const merged: { from: bigint; to: bigint }[] = [];
  for (const w of sorted) {
    const prev = merged.at(-1);
    if (prev && w.from <= prev.to + 1n && w.to - prev.from < MAX_LOG_RANGE_BLOCKS) {
      if (w.to > prev.to) prev.to = w.to;
    } else {
      merged.push({ ...w });
    }
  }
  return merged;
}

async function fetchRoundsViaChainlinkWalk(
  client: BackfillRpcClient, feedAddress: Address, aggregatorAddress: Address, decimalsResult: number,
  effectiveStart: number, rangeEnd: number, head: bigint, anchor: { headTs: number; blocksPerSec: number },
): Promise<PriceRound[] | null> {
  let latest: unknown;
  try {
    latest = await client.readContract({ address: feedAddress, abi: roundDataAbi, functionName: 'latestRoundData' });
  } catch {
    return null;
  }
  if (!Array.isArray(latest) || typeof latest[0] !== 'bigint' || typeof latest[1] !== 'bigint' || typeof latest[3] !== 'bigint') {
    return null;
  }
  const latestRoundId = latest[0];
  const phaseMask = latestRoundId >> 64n;
  const latestAggRound = latestRoundId & ((1n << 64n) - 1n);
  if (latestAggRound <= 0n) return null;

  const discovered: { aggRoundId: bigint; updatedAt: number }[] = [];
  let reachedStart = false;
  let cursor = latestAggRound;

  const pushTuple = (tuple: unknown): boolean => {
    if (!Array.isArray(tuple) || typeof tuple[0] !== 'bigint' || typeof tuple[1] !== 'bigint' || typeof tuple[3] !== 'bigint') return false;
    const updatedAt = Number(tuple[3]);
    if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0 || tuple[1] <= 0n) return false;
    const aggRoundId = tuple[0] & ((1n << 64n) - 1n);
    if (updatedAt <= rangeEnd && updatedAt >= effectiveStart) {
      discovered.push({ aggRoundId, updatedAt });
    }
    if (updatedAt < effectiveStart) {
      reachedStart = true;
      return false;
    }
    return true;
  };

  if (!pushTuple(latest)) {
    if (!reachedStart) return null;
  } else {
    cursor = latestAggRound - 1n;
    for (let batch = 0; batch < ROUND_WALK_MAX_BATCHES && cursor > 0n && !reachedStart; batch += 1) {
      const count = cursor < BigInt(ROUND_WALK_BATCH_SIZE) ? Number(cursor) : ROUND_WALK_BATCH_SIZE;
      const contracts = Array.from({ length: count }, (_, idx) => ({
        address: feedAddress,
        abi: roundDataAbi,
        functionName: 'getRoundData' as const,
        args: [(phaseMask << 64n) | (cursor - BigInt(idx))] as const,
      }));
      let batchTuples: (unknown | null)[];
      if (client.multicall) {
        const res = await client.multicall({ contracts, allowFailure: true }).catch(() => null);
        if (!res) return null;
        batchTuples = res.map((entry) => {
          const item = entry as { status?: string; result?: unknown } | null;
          return item && item.status === 'success' ? item.result : null;
        });
      } else {
        batchTuples = await Promise.all(
          contracts.map((c) => client.readContract({ address: c.address, abi: c.abi, functionName: c.functionName, args: c.args }).catch(() => null)),
        );
      }
      let hitFailureBeforeStart = false;
      for (const tuple of batchTuples) {
        if (tuple === null) { hitFailureBeforeStart = true; break; }
        if (!pushTuple(tuple)) {
          if (!reachedStart) hitFailureBeforeStart = true;
          break;
        }
      }
      if (hitFailureBeforeStart && !reachedStart) return null;
      cursor -= BigInt(count);
    }
  }
  if (!reachedStart && cursor > 0n) return null;
  if (discovered.length === 0) return [];

  // Fetch exact canonical AnswerUpdated logs around each discovered round's estimated block.
  const halfWindow = 900n;
  const estWindows = discovered.map(({ updatedAt }) => {
    const delta = BigInt(Math.round(Math.max(0, anchor.headTs - updatedAt) * anchor.blocksPerSec));
    const est = delta >= head ? 0n : head - delta;
    return { from: est > halfWindow ? est - halfWindow : 0n, to: est + halfWindow > head ? head : est + halfWindow };
  });
  const merged = mergeBlockWindows(estWindows, head);
  const byRoundId = new Map<bigint, PriceRound>();
  for (const w of merged) {
    const logs = await client.getLogs({ address: aggregatorAddress, fromBlock: w.from, toBlock: w.to, event: answerUpdatedEvent });
    for (const round of decodeAnswerUpdatedLogs(logs, aggregatorAddress, decimalsResult)) {
      byRoundId.set(round.roundId, round);
    }
  }
  // If block-time drift placed any round outside its estimated window, locate that round's exact block once.
  const missed = discovered.filter((d) => !byRoundId.has(d.aggRoundId));
  for (const m of missed) {
    const exactBlock = await blockAtOrAfter(client, m.updatedAt, head, anchor);
    const from = exactBlock > 250n ? exactBlock - 250n : 0n;
    const to = exactBlock + 250n > head ? head : exactBlock + 250n;
    const logs = await client.getLogs({ address: aggregatorAddress, fromBlock: from, toBlock: to, event: answerUpdatedEvent });
    for (const round of decodeAnswerUpdatedLogs(logs, aggregatorAddress, decimalsResult)) {
      byRoundId.set(round.roundId, round);
    }
  }
  // Fail closed to getLogsChunked if any discovered round's canonical log still could not be located.
  if (discovered.some((d) => !byRoundId.has(d.aggRoundId))) return null;
  return [...byRoundId.values()];
}

// `feedAddress` is the PROXY address — the same one callers enqueue jobs under and every read
// (findRoundAtOrBefore, the quote_usd_feeds row itself) keys by. Chainlink's AnswerUpdated event
// is emitted only by the underlying AGGREGATOR, never the proxy (verified live: 0 logs at 3 real
// proxies, real logs at their aggregators) — this function resolves the aggregator itself via the
// proxy's own aggregator() getter on every call (cheap, and correct across a phase/aggregator
// rotation) rather than trusting a possibly-stale stored aggregator_address.
export async function backfillRoundsForFeed(
  client: BackfillRpcClient, pool: Pool, chainId: number, feedAddress: Address, rangeStart: number, rangeEnd: number,
): Promise<number> {
  const head = await client.getBlockNumber();
  const aggregatorResult = await client.readContract({ address: feedAddress, abi: aggregatorAbi, functionName: 'aggregator' });
  if (typeof aggregatorResult !== 'string' || !aggregatorResult.startsWith('0x')) {
    throw new Error(`Invalid aggregator() response for feed ${feedAddress}`);
  }
  const aggregatorAddress = aggregatorResult as Address;

  // If a prior completed round_backfill job already covered up to `coveredEnd` inside
  // `[rangeStart - MAX_PRICE_AGE_SECONDS, rangeStart]`, every round (and its 24h predecessor) up to
  // `coveredEnd` is already in `quote_usd_price_rounds` — no need to re-scan 24h (~345k blocks) on
  // every 5-minute rolling window tick. Clamp by the job's own `created_at` timestamp (strictly <=
  // completion time) so a legacy job enqueued with a future `range_end` can never tighten
  // `effectiveStart` past when it actually existed.
  let effectiveStart = rangeStart - MAX_PRICE_AGE_SECONDS;
  const covered = await pool.query<{ max_end: string | number | null }>(
    `SELECT MAX(LEAST(range_end, FLOOR(EXTRACT(EPOCH FROM created_at))::bigint)) AS max_end FROM price_jobs
     WHERE chain_id = $1 AND job_type = 'round_backfill' AND feed_address = $2 AND status = 'done'
       AND LEAST(range_end, FLOOR(EXTRACT(EPOCH FROM created_at))::bigint) >= $3
       AND LEAST(range_end, FLOOR(EXTRACT(EPOCH FROM created_at))::bigint) <= $4`,
    [chainId, feedAddress.toLowerCase(), effectiveStart, rangeStart],
  ).catch(() => ({ rows: [] as { max_end: string | number | null }[] }));
  const maxCoveredEnd = covered.rows[0]?.max_end;
  let anchor: { headTs: number; blocksPerSec: number } | undefined;
  if (head > 10_000n) {
    const sampleBack = 4096n;
    const [headBlock, sampleBlock] = await Promise.all([
      client.getBlock({ blockNumber: head }),
      client.getBlock({ blockNumber: head - sampleBack }),
    ]);
    const headTs = Number(headBlock.timestamp);
    const dt = headTs - Number(sampleBlock.timestamp);
    if (dt > 0) anchor = { headTs, blocksPerSec: Number(sampleBack) / dt };
  }
  if (maxCoveredEnd !== null && maxCoveredEnd !== undefined) {
    const cappedCovered = anchor ? Math.min(Number(maxCoveredEnd), anchor.headTs) : Number(maxCoveredEnd);
    if (cappedCovered > effectiveStart) {
      // 300s overlap guards against RPC node head lagging wall-clock by a few minutes on the prior tick.
      effectiveStart = Math.max(effectiveStart, cappedCovered - 300);
    }
  }

  const [fromBlock, toBlock, decimalsResult] = await Promise.all([
    blockAtOrAfter(client, effectiveStart, head, anchor),
    rangeEnd >= Math.floor(Date.now() / 1000) ? Promise.resolve(head) : blockAtOrAfter(client, rangeEnd, head, anchor),
    client.readContract({ address: aggregatorAddress, abi: decimalsAbi, functionName: 'decimals' }),
  ]);
  if (typeof decimalsResult !== 'number' || !Number.isInteger(decimalsResult) || decimalsResult < 0 || decimalsResult > 255) {
    throw new Error(`Invalid decimals() for aggregator ${aggregatorAddress}`);
  }

  let rounds: PriceRound[] | null = null;
  if (anchor && toBlock > fromBlock && toBlock - fromBlock > ROUND_WALK_THRESHOLD_BLOCKS) {
    rounds = await fetchRoundsViaChainlinkWalk(client, feedAddress, aggregatorAddress, decimalsResult, effectiveStart, rangeEnd, head, anchor);
  }
  if (rounds === null) {
    const logs = await getLogsChunked(client, aggregatorAddress, fromBlock, toBlock, answerUpdatedEvent);
    rounds = decodeAnswerUpdatedLogs(logs, aggregatorAddress, decimalsResult);
  }
  return upsertPriceRounds(pool, chainId, feedAddress, rounds);
}

const LIVE_HEAD_MAX_LOOKBACK_BLOCKS = 10_000n;

/**
 * Fast live-head sync for all verified Chainlink aggregator feeds on `chainId`.
 * Uses a single Multicall3 batch to read `latestRoundData()`, `aggregator()`, and `decimals()`
 * across all verified feeds, and only issues `eth_getLogs` for feeds whose on-chain head has
 * advanced past the newest stored round in `quote_usd_price_rounds`. This keeps USD candles,
 * 24h volume, and trade valuations locked to the live on-chain oracle without waiting for a
 * 5-minute rolling bucket or queueing behind unrelated `feed_resolution` jobs.
 */
export async function syncLatestAggregatorRounds(
  client: BackfillRpcClient, pool: Pool, chainId: number,
): Promise<{ checked: number; inserted: number }> {
  const feedsResult = await pool.query<{
    feed_address: string;
    max_updated_at: string | number | null;
    max_block_number: string | number | null;
    max_round_id: string | null;
  }>(
    `SELECT f.feed_address,
            MAX(r.updated_at) AS max_updated_at,
            MAX(r.block_number) AS max_block_number,
            MAX(r.round_id)::text AS max_round_id
     FROM (
       SELECT DISTINCT feed_address FROM quote_usd_feeds
       WHERE chain_id = $1 AND verification_status = 'verified'
         AND discovery_source NOT IN ('stock-reference', 'derived-pool')
     ) f
     LEFT JOIN quote_usd_price_rounds r
       ON r.chain_id = $1 AND r.feed_address = f.feed_address
       AND r.log_index < 2147483647
     GROUP BY f.feed_address`,
    [chainId],
  );
  const feeds = feedsResult.rows;
  if (feeds.length === 0) return { checked: 0, inserted: 0 };

  const contracts = feeds.flatMap((row) => {
    const addr = row.feed_address as Address;
    return [
      { address: addr, abi: roundDataAbi, functionName: 'latestRoundData' as const },
      { address: addr, abi: aggregatorAbi, functionName: 'aggregator' as const },
      { address: addr, abi: decimalsAbi, functionName: 'decimals' as const },
    ];
  });

  let results: (unknown | null)[];
  if (client.multicall) {
    const raw = await client.multicall({ contracts, allowFailure: true });
    results = raw.map((entry) => {
      const item = entry as { status?: string; result?: unknown } | null;
      return item && item.status === 'success' ? item.result : null;
    });
  } else {
    results = await Promise.all(
      contracts.map((c) => client.readContract({ address: c.address, abi: c.abi, functionName: c.functionName }).catch(() => null)),
    );
  }

  let head: bigint | null = null;
  let inserted = 0;

  for (let i = 0; i < feeds.length; i += 1) {
    const feed = feeds[i]!;
    const latest = results[i * 3];
    const aggregatorResult = results[i * 3 + 1];
    const decimalsResult = results[i * 3 + 2];
    if (
      !Array.isArray(latest) || typeof latest[0] !== 'bigint' || typeof latest[1] !== 'bigint' || typeof latest[3] !== 'bigint'
      || latest[1] <= 0n
      || typeof aggregatorResult !== 'string' || !aggregatorResult.startsWith('0x')
      || typeof decimalsResult !== 'number' || !Number.isInteger(decimalsResult) || decimalsResult < 0 || decimalsResult > 255
    ) {
      continue;
    }
    const latestAggRound = latest[0] & ((1n << 64n) - 1n);
    const latestUpdatedAt = Number(latest[3]);
    const dbMaxUpdatedAt = feed.max_updated_at === null ? null : Number(feed.max_updated_at);
    const dbMaxRoundId = feed.max_round_id === null ? null : BigInt(feed.max_round_id);
    if (dbMaxUpdatedAt !== null && latestUpdatedAt <= dbMaxUpdatedAt && dbMaxRoundId !== null && latestAggRound <= dbMaxRoundId) {
      continue;
    }

    if (head === null) head = await client.getBlockNumber();
    const minBlock = head > LIVE_HEAD_MAX_LOOKBACK_BLOCKS ? head - LIVE_HEAD_MAX_LOOKBACK_BLOCKS : 0n;
    const dbMaxBlock = feed.max_block_number === null ? null : BigInt(String(feed.max_block_number));
    const fromBlock = dbMaxBlock !== null && dbMaxBlock > minBlock
      ? dbMaxBlock
      : (head >= MAX_LOG_RANGE_BLOCKS && dbMaxBlock === null ? head - (MAX_LOG_RANGE_BLOCKS - 1n) : minBlock);
    if (fromBlock > head) continue;

    try {
      const logs = await getLogsChunked(client, aggregatorResult as Address, fromBlock, head, answerUpdatedEvent);
      const decoded = decodeAnswerUpdatedLogs(logs, aggregatorResult as Address, decimalsResult);
      if (decoded.length > 0) {
        inserted += await upsertPriceRounds(pool, chainId, feed.feed_address, decoded);
      }
    } catch {
      // Transient RPC failure on one feed must not abort live-head updates for other feeds.
    }
  }
  return { checked: feeds.length, inserted };
}
