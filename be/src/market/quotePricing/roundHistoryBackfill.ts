import { parseAbi, parseAbiItem, type Address } from 'viem';
import type { Pool } from 'pg';
import { createBlockLocator, type BlockClient } from '../../chains/blockLocator.js';
import { upsertPriceRounds, type PriceRound } from './priceRounds.js';
import { MAX_PRICE_AGE_SECONDS } from './tradeValuation.js';

const proxyAbi = parseAbi(['function aggregator() view returns (address)']);
const aggregatorAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function latestRound() view returns (uint256)',
  'function getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)',
]);
const answerUpdated = parseAbiItem('event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)');

export interface RoundHistoryClient extends BlockClient {
  readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  multicall?(parameters: {
    contracts: readonly { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[];
    allowFailure?: boolean;
  }): Promise<readonly unknown[]>;
  getLogs(parameters: {
    address: Address; event: typeof answerUpdated; args?: { roundId: bigint }; fromBlock: bigint; toBlock: bigint;
  }): Promise<readonly { blockNumber: bigint; logIndex: number; args?: { roundId?: bigint; current?: bigint; updatedAt?: bigint } }[]>;
}
export interface RoundHistoryResult { examined: number; inserted: number; alreadyStored: number; unlocated: number; reachedStart: boolean }

const MAX_LOG_RANGE_BLOCKS = 2000n;
const MULTICALL_BATCH_SIZE = 32;

function isContractRevertError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; shortMessage?: unknown; message?: unknown; cause?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  if (name === 'ContractFunctionRevertedError' || name === 'ContractFunctionZeroDataError') return true;
  const msg = `${typeof err.shortMessage === 'string' ? err.shortMessage : ''} ${typeof err.message === 'string' ? err.message : ''}`;
  // Never misclassify RPC rate limits, HTTP/transport failures, or timeouts as contract reverts.
  if (/\b429\b|rate.?limit|timeout|timed out|ECONN|ENOTFOUND|ETIMEDOUT|fetch failed|HTTP request failed|status:\s*5\d\d/i.test(msg)) {
    return false;
  }
  if (/revert|No data present|execution reverted/i.test(msg)) return true;
  return err.cause ? isContractRevertError(err.cause) : false;
}

function mergeWindows(windows: { from: bigint; to: bigint }[], head: bigint): { from: bigint; to: bigint }[] {
  if (windows.length === 0) return [];
  const sorted = windows
    .map((w) => ({ from: w.from < 1n ? 1n : w.from, to: w.to > head ? head : w.to }))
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

/**
 * Fills the oracle round history of one feed back to `fromSeconds - 24 h` (the freshness ceiling: a round older than that can never value a trade).
 * Rounds are read directly with the aggregator's `getRoundData` (batched via Multicall3 when available); each round's exact block and log index come
 * from canonical `AnswerUpdated` logs (windowed `eth_getLogs` with exact `locate()` fallback on any drift). A round whose log cannot be found is
 * skipped and counted, never stored with a guessed position.
 * Storing a round also marks the affected volume / candle buckets dirty (`upsertPriceRounds`), so the rollup workers recompute them. Safe to re-run.
 */
export async function backfillRoundHistory(client: RoundHistoryClient, pool: Pool, chainId: number, feedAddress: Address, fromSeconds: number,
  options: { concurrency?: number; log?: (message: string) => void } = {}): Promise<RoundHistoryResult> {
  const log = options.log ?? (() => {});
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const aggregator = await client.readContract({ address: feedAddress, abi: proxyAbi, functionName: 'aggregator' }) as Address;
  const [latest, decimals] = await Promise.all([
    client.readContract({ address: aggregator, abi: aggregatorAbi, functionName: 'latestRound' }) as Promise<bigint>,
    client.readContract({ address: aggregator, abi: aggregatorAbi, functionName: 'decimals' }) as Promise<number>,
  ]);
  const storedRows = (await pool.query<{ round_id: string; updated_at: string | number }>(
    'SELECT round_id::text AS round_id, updated_at FROM quote_usd_price_rounds WHERE chain_id = $1 AND feed_address = $2',
    [chainId, feedAddress.toLowerCase()],
  )).rows;
  const storedUpdatedAt = new Map<string, number>();
  for (const row of storedRows) storedUpdatedAt.set(String(row.round_id), Number(row.updated_at));
  const locate = createBlockLocator(client);
  const stopBefore = fromSeconds - MAX_PRICE_AGE_SECONDS;
  const result: RoundHistoryResult = { examined: 0, inserted: 0, alreadyStored: 0, unlocated: 0, reachedStart: false };

  // Fast batched path when the RPC client supports Multicall3 (real viem client): 32 getRoundData()
  // calls per Multicall + piecewise-linear anchor table + merged 2000-block getLogs windows,
  // falling back to locate() only on rare drift.
  if (client.multicall) {
    const head = await client.getBlockNumber();
    // Seed a sorted piecewise-linear (ts -> block) anchor table from DB rounds + 6 sampled blocks
    // across the recent 12M-block window so timestamp->block prediction stays within +-200 blocks
    // (avoiding binary-search RPC storms when block cadence drifts over multi-day histories).
    const anchors: { ts: number; block: bigint }[] = [];
    const addAnchor = (ts: number, block: bigint) => {
      if (!Number.isFinite(ts) || ts <= 0 || block < 1n) return;
      anchors.push({ ts, block });
    };
    const dbAnchors = await pool.query<{ updated_at: string | number; block_number: string }>(
      `SELECT updated_at, block_number::text AS block_number FROM (
         SELECT updated_at, block_number,
                ROW_NUMBER() OVER (ORDER BY updated_at ASC) AS rn,
                COUNT(*) OVER () AS total
         FROM quote_usd_price_rounds WHERE chain_id = $1 AND updated_at > 0
       ) s WHERE rn = 1 OR rn = total OR rn % GREATEST(1, total / 30) = 0`,
      [chainId],
    ).catch(() => ({ rows: [] as { updated_at: string | number; block_number: string }[] }));
    for (const r of dbAnchors.rows) addAnchor(Number(r.updated_at), BigInt(r.block_number));

    const sampleOffsets = [0n, 50_000n, 500_000n, 2_000_000n, 5_000_000n, 10_000_000n, 12_000_000n];
    for (const off of sampleOffsets) {
      if (head > off) {
        const blk = head - off;
        try {
          const b = await client.getBlock({ blockNumber: blk });
          addAnchor(Number(b.timestamp), blk);
        } catch { /* skip */ }
      }
    }
    const sortAnchors = () => { anchors.sort((a, b) => a.ts - b.ts); };
    sortAnchors();

    const estimateBlock = (targetTs: number): bigint | null => {
      if (anchors.length < 2) return null;
      if (targetTs <= anchors[0]!.ts) {
        const a = anchors[0]!; const b = anchors[1]!;
        const dt = b.ts - a.ts;
        if (dt <= 0) return a.block;
        const rate = Number(b.block - a.block) / dt;
        const est = a.block - BigInt(Math.round((a.ts - targetTs) * rate));
        return est < 1n ? 1n : est;
      }
      const last = anchors[anchors.length - 1]!;
      if (targetTs >= last.ts) {
        const prev = anchors[anchors.length - 2]!;
        const dt = last.ts - prev.ts;
        if (dt <= 0) return last.block;
        const rate = Number(last.block - prev.block) / dt;
        const est = last.block + BigInt(Math.round((targetTs - last.ts) * rate));
        return est > head ? head : est;
      }
      // Binary search for bracketing anchors [lo, hi]
      let lo = 0; let hi = anchors.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (anchors[mid]!.ts <= targetTs) lo = mid; else hi = mid;
      }
      const a = anchors[lo]!; const b = anchors[hi]!;
      const dt = b.ts - a.ts;
      if (dt <= 0) return a.block;
      const frac = (targetTs - a.ts) / dt;
      const est = a.block + BigInt(Math.round(Number(b.block - a.block) * frac));
      return est < 1n ? 1n : est > head ? head : est;
    };

    const DB_FLUSH_THRESHOLD = 256;
    let pendingDbBatch: PriceRound[] = [];
    const flushDbBatch = async (): Promise<number> => {
      if (pendingDbBatch.length === 0) return 0;
      const toWrite = pendingDbBatch;
      pendingDbBatch = [];
      const t0 = Date.now();
      result.inserted += await upsertPriceRounds(pool, chainId, feedAddress, toWrite);
      return Date.now() - t0;
    };

    let next = latest;
    while (next >= 1n && !result.reachedStart) {
      const ids: bigint[] = [];
      for (let id = next; id >= 1n && ids.length < MULTICALL_BATCH_SIZE; id -= 1n) ids.push(id);

      // Skip RPC getRoundData completely for rounds already stored in DB.
      const toFetch: bigint[] = [];
      for (const id of ids) {
        if (!storedUpdatedAt.has(id.toString())) toFetch.push(id);
      }

      const tBatch = Date.now();
      let tMc = 0; let tLogs = 0; let tLoc = 0; let tDb = 0; let locCount = 0;
      const fetched = new Map<string, readonly unknown[] | null>();
      if (toFetch.length > 0) {
        const t0 = Date.now();
        const res = await client.multicall({
          contracts: toFetch.map((roundId) => ({
            address: aggregator, abi: aggregatorAbi, functionName: 'getRoundData', args: [roundId],
          })),
          allowFailure: true,
        });
        tMc = Date.now() - t0;
        for (let i = 0; i < toFetch.length; i += 1) {
          const item = res[i] as { status?: string; result?: unknown; error?: unknown } | undefined;
          if (item && item.status === 'success' && Array.isArray(item.result)) {
            fetched.set(toFetch[i]!.toString(), item.result);
          } else if (item && item.status === 'failure' && item.error !== undefined && !isContractRevertError(item.error)) {
            // Outer Multicall3 transport/429/timeout error — rethrow instead of falsely marking reachedStart=true.
            throw item.error;
          } else {
            fetched.set(toFetch[i]!.toString(), null);
          }
        }
      }

      const pendingRounds: { roundId: bigint; answerRaw: bigint; startedAt: number; updatedAt: number }[] = [];
      for (const id of ids) {
        const key = id.toString();
        result.examined += 1;
        const knownTs = storedUpdatedAt.get(key);
        if (knownTs !== undefined) {
          result.alreadyStored += 1;
          if (knownTs < stopBefore) { result.reachedStart = true; break; }
          continue;
        }
        const data = fetched.get(key) ?? null;
        if (!data || typeof data[1] !== 'bigint' || typeof data[3] !== 'bigint') {
          result.reachedStart = true;
          break;
        }
        const updatedAt = Number(data[3]);
        if (updatedAt <= 0 || data[1] <= 0n) {
          result.unlocated += 1;
          continue;
        }
        pendingRounds.push({ roundId: id, answerRaw: data[1], startedAt: Number(data[2]), updatedAt });
        if (updatedAt < stopBefore) { result.reachedStart = true; break; }
      }

      if (pendingRounds.length > 0) {
        const foundPos = new Map<string, { blockNumber: bigint; logIndex: number }>();
        // Use indexed ETH trades (`trades_quote_timestamp_idx`) as a sub-millisecond exact block hint
        // (eliminating ~25 RPC getBlock binary-search calls per round across multi-million-block histories).
        const tradeHints = new Map<number, bigint>();
        try {
          const uniqueTs = [...new Set(pendingRounds.map((r) => r.updatedAt))];
          const hintRows = await pool.query<{ ts: number; block_number: string | null; trade_ts: number | null }>(
            `SELECT u.ts, t.block_number::text AS block_number, t.timestamp AS trade_ts
             FROM unnest($2::integer[]) AS u(ts)
             LEFT JOIN LATERAL (
               SELECT block_number, timestamp FROM trades
               WHERE chain_id = $1
                 AND quote_asset_address = '0x0000000000000000000000000000000000000000'
                 AND timestamp >= u.ts - 120 AND timestamp <= u.ts + 120
               ORDER BY timestamp ASC LIMIT 1
             ) t ON true`,
            [chainId, uniqueTs],
          );
          for (const row of hintRows.rows) {
            if (row.block_number !== null && row.trade_ts !== null) {
              const blk = BigInt(row.block_number);
              const dt = row.ts - Number(row.trade_ts);
              const adj = blk + BigInt(Math.round(dt * 8));
              tradeHints.set(Number(row.ts), adj < 1n ? 1n : adj > head ? head : adj);
            }
          }
        } catch { /* fallback to anchor estimate below */ }

        const halfWindow = 950n;
        const windows: { from: bigint; to: bigint }[] = [];
        for (const r of pendingRounds) {
          const est = tradeHints.get(r.updatedAt) ?? estimateBlock(r.updatedAt);
          if (est !== null) {
            windows.push({ from: est > halfWindow ? est - halfWindow : 1n, to: est + halfWindow > head ? head : est + halfWindow });
          }
        }
        let addedAnchors = false;
        const mergedWins = mergeWindows(windows, head);
        const tLogsStart = Date.now();
        for (let wi = 0; wi < mergedWins.length; wi += 1) {
          if (wi > 0) await new Promise((resolve) => setTimeout(resolve, 150));
          const w = mergedWins[wi]!;
          const logs = await client.getLogs({ address: aggregator, event: answerUpdated, fromBlock: w.from, toBlock: w.to });
          for (const entry of logs) {
            const rId = entry.args?.roundId;
            if (typeof rId === 'bigint') {
              foundPos.set(rId.toString(), { blockNumber: entry.blockNumber, logIndex: entry.logIndex });
              if (typeof entry.args?.updatedAt === 'bigint') {
                addAnchor(Number(entry.args.updatedAt), entry.blockNumber);
                addedAnchors = true;
              }
            }
          }
        }
        tLogs = Date.now() - tLogsStart;
        if (addedAnchors) sortAnchors();

        // Exact binary-search fallback only for rounds that drifted outside their estimated window.
        const tLocStart = Date.now();
        for (const r of pendingRounds) {
          if (foundPos.has(r.roundId.toString())) continue;
          locCount += 1;
          const upTo = await locate(r.updatedAt);
          if (!upTo) continue;
          const fromBlock = upTo.block > 25n ? upTo.block - 25n : 1n;
          let logs = await client.getLogs({ address: aggregator, event: answerUpdated, args: { roundId: r.roundId }, fromBlock, toBlock: upTo.block });
          if (logs.length === 0) {
            const before = await locate(r.updatedAt - 1);
            const exactFrom = before ? before.block + 1n : 1n;
            logs = await client.getLogs({ address: aggregator, event: answerUpdated, args: { roundId: r.roundId }, fromBlock: exactFrom, toBlock: upTo.block });
          }
          const hit = logs[0];
          if (hit) {
            foundPos.set(r.roundId.toString(), { blockNumber: hit.blockNumber, logIndex: hit.logIndex });
            addAnchor(r.updatedAt, hit.blockNumber);
            sortAnchors();
          }
        }
        tLoc = Date.now() - tLocStart;

        for (const r of pendingRounds) {
          const pos = foundPos.get(r.roundId.toString());
          if (!pos) {
            result.unlocated += 1;
          } else {
            pendingDbBatch.push({
              roundId: r.roundId, answerRaw: r.answerRaw, decimals,
              startedAt: r.startedAt, updatedAt: r.updatedAt,
              blockNumber: pos.blockNumber, logIndex: pos.logIndex,
            });
          }
        }
        if (pendingDbBatch.length >= DB_FLUSH_THRESHOLD) {
          tDb = await flushDbBatch();
        }
      }

      next = ids[ids.length - 1]! - 1n;
      if (next < 1n) result.reachedStart = true;
      if (result.reachedStart && pendingDbBatch.length > 0) {
        tDb += await flushDbBatch();
      }
      const dtBatch = Date.now() - tBatch;
      const timing = dtBatch >= 1000 ? ` [mc=${tMc}ms logs=${tLogs}ms loc=${tLoc}ms(${locCount}) db=${tDb}ms]` : '';
      log(`${feedAddress.slice(0, 10)} examined=${result.examined} inserted=${result.inserted} stored=${result.alreadyStored} unlocated=${result.unlocated}${timing}`);
    }
    if (pendingDbBatch.length > 0) await flushDbBatch();
    return result;
  }

  async function readOne(roundId: bigint): Promise<{ round: PriceRound | null; updatedAt: number } | null> {
    const knownTs = storedUpdatedAt.get(roundId.toString());
    if (knownTs !== undefined) return { round: null, updatedAt: knownTs };
    let data: unknown;
    try {
      data = await client.readContract({ address: aggregator, abi: aggregatorAbi, functionName: 'getRoundData', args: [roundId] });
    } catch (error) {
      if (isContractRevertError(error)) return null;
      throw error;
    }
    if (!Array.isArray(data) || typeof data[1] !== 'bigint' || typeof data[3] !== 'bigint') return null;
    const updatedAt = Number(data[3]);
    if (updatedAt <= 0 || data[1] <= 0n) return null;
    // The blocks that carry exactly this timestamp are the only candidates for the AnswerUpdated log.
    const before = await locate(updatedAt - 1);
    const upTo = await locate(updatedAt);
    if (!upTo) return { round: null, updatedAt };
    const fromBlock = before ? before.block + 1n : 1n;
    const logs = await client.getLogs({ address: aggregator, event: answerUpdated, args: { roundId }, fromBlock, toBlock: upTo.block });
    const hit = logs[0];
    if (!hit) return { round: null, updatedAt };
    return { round: { roundId, answerRaw: data[1], decimals, startedAt: Number(data[2]), updatedAt, blockNumber: hit.blockNumber, logIndex: hit.logIndex }, updatedAt };
  }

  let next = latest;
  while (next >= 1n && !result.reachedStart) {
    const ids: bigint[] = [];
    for (let id = next; id >= 1n && ids.length < concurrency * 4; id -= 1n) ids.push(id);
    const reads = new Array<Awaited<ReturnType<typeof readOne>>>(ids.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (let index = cursor++; index < ids.length; index = cursor++) reads[index] = await readOne(ids[index]!);
    }));
    const batch: PriceRound[] = [];
    for (let index = 0; index < ids.length; index += 1) {
      const read = reads[index];
      result.examined += 1;
      if (read === null) { result.reachedStart = true; break; } // before the feed's first round
      if (read.round === null) { if (storedUpdatedAt.has(ids[index]!.toString())) result.alreadyStored += 1; else result.unlocated += 1; } else batch.push(read.round);
      if (read.updatedAt < stopBefore) { result.reachedStart = true; break; }
    }
    if (batch.length > 0) result.inserted += await upsertPriceRounds(pool, chainId, feedAddress, batch);
    next = ids[ids.length - 1]! - 1n;
    if (next < 1n) result.reachedStart = true; // walked down to the feed's first round
    log(`${feedAddress.slice(0, 10)} examined=${result.examined} inserted=${result.inserted} stored=${result.alreadyStored} unlocated=${result.unlocated}`);
  }
  return result;
}
