import { ContractFunctionExecutionError, parseAbi, zeroAddress, type Address } from 'viem';
import type { Database } from '../../db/client.js';
import type { EnvioReadSource } from '../../envioSync/envioGraphql.js';
import { mapWithConcurrency } from '../../indexer/concurrency.js';
import { readV1CoreMetadataOutcomes, readV2CoreMetadataOutcomes } from './coreMetadata.js';
import { classifyReadError, ponsExtendedMetadataAbi, readExtendedTokenMetadataOutcomes, readLaunchTimestamp,
  type BlockReadClient, type ExtendedMetadataReadClient, type ReadOutcome } from './extendedMetadata.js';
import { claimDueMetadataLaunches, finishCoreMetadataLaunch, finishMetadataLaunch, type ClaimedMetadataLaunch } from './metadataEnrichmentStore.js';
import { notifyChanged } from '../../envioSync/notifyChanges.js';
import { lookupLaunch, repriceNullPricedTrades, repriceNullPricedTradesBatch } from '../../envioSync/incrementalSync.js';
import { v1GraduationAbi, v1TokenAbi } from './v1/abi.js';
import type { V1ReadClient } from './v1/state.js';
import type { V2QuoteClient } from './v2/adapter.js';

const erc20MetadataAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]);

type MulticallCapableClient = ExtendedMetadataReadClient & BlockReadClient & V1ReadClient & V2QuoteClient & {
  multicall?(parameters: {
    contracts: readonly { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[];
    allowFailure?: boolean;
    batchSize?: number;
  }): Promise<readonly unknown[]>;
};

const MULTICALL_CHUNK_SIZE = 200;
const MULTICALL_BATCH_SIZE_BYTES = 8192;

function isOuterAggregate3Failure(error: unknown): boolean {
  return error instanceof ContractFunctionExecutionError && error.functionName === 'aggregate3';
}

function callKey(address: string, functionName: string, args?: readonly unknown[]): string {
  const argKey = args && args.length > 0 ? args.map((a) => String(a).toLowerCase()).join(',') : '';
  return `${address.toLowerCase()}:${functionName}:${argKey}`;
}

async function buildBatchMetadataClient(
  db: Database,
  client: MulticallCapableClient,
  claims: readonly ClaimedMetadataLaunch[],
): Promise<ExtendedMetadataReadClient & BlockReadClient & V1ReadClient & V2QuoteClient> {
  const preloadedCalls = new Map<string, { status: 'success'; result: unknown } | { status: 'failure'; error: unknown }>();
  if (client.multicall && claims.length >= 1) {
    const contracts: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }[] = [];
    const queued = new Set<string>();
    const enqueue = (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) => {
      const key = callKey(address, functionName, args);
      if (queued.has(key)) return;
      queued.add(key);
      contracts.push(args ? { address, abi, functionName, args } : { address, abi, functionName });
    };
    for (const claim of claims) {
      const token = claim.tokenAddress as Address;
      if (claim.coreMetadataReadState === 'pending') {
        if (claim.protocolVersion === 'v1') {
          enqueue(token, v1TokenAbi, 'name');
          enqueue(token, v1TokenAbi, 'symbol');
          enqueue(token, v1TokenAbi, 'decimals');
          enqueue(token, v1TokenAbi, 'liquidityPool');
          enqueue(claim.factoryAddress as Address, v1GraduationAbi, 'graduationStatus', [token]);
        } else {
          enqueue(token, erc20MetadataAbi, 'name');
          enqueue(token, erc20MetadataAbi, 'symbol');
          enqueue(token, erc20MetadataAbi, 'decimals');
          if (claim.quoteAssetSymbol === null && claim.quoteAssetAddress.toLowerCase() !== zeroAddress) {
            enqueue(claim.quoteAssetAddress as Address, erc20MetadataAbi, 'symbol');
            enqueue(claim.quoteAssetAddress as Address, erc20MetadataAbi, 'decimals');
          }
        }
      }
      if (claim.logoReadState === 'pending') enqueue(token, ponsExtendedMetadataAbi, 'logo');
      if (claim.descriptionReadState === 'pending') enqueue(token, ponsExtendedMetadataAbi, 'description');
      if (claim.socialsReadState === 'pending') enqueue(token, ponsExtendedMetadataAbi, 'socials');
    }
    for (let offset = 0; offset < contracts.length; offset += MULTICALL_CHUNK_SIZE) {
      const slice = contracts.slice(offset, offset + MULTICALL_CHUNK_SIZE);
      try {
        const results = await client.multicall({ contracts: slice, allowFailure: true, batchSize: MULTICALL_BATCH_SIZE_BYTES });
        let outerTransportError: unknown = null;
        for (let i = 0; i < slice.length; i += 1) {
          const item = slice[i]!;
          const res = results[i] as { status?: string; result?: unknown; error?: unknown } | undefined;
          if (!res) continue;
          const key = callKey(item.address, item.functionName, item.args);
          if (res.status === 'success') {
            preloadedCalls.set(key, { status: 'success', result: res.result });
          } else if (isOuterAggregate3Failure(res.error)) {
            // When the outer Multicall3.aggregate3 call itself fails (e.g. a gas-griefing token or HTTP 429),
            // viem returns that outer error for EVERY sub-call in the slice. Never cache a non-transport outer
            // revert as a per-token revert (which would permanently poison innocent launches to done+null);
            // and on outer transport failure, short-circuit remaining slices to prevent an individual-call RPC storm.
            const outcome = classifyReadError(res.error);
            if (outcome.state === 'pending' && outcome.errorKind === 'transport') {
              outerTransportError = res.error;
              break;
            }
          } else {
            preloadedCalls.set(key, { status: 'failure', error: res.error });
          }
        }
        if (outerTransportError !== null) {
          for (let j = offset; j < contracts.length; j += 1) {
            const rem = contracts[j]!;
            const remKey = callKey(rem.address, rem.functionName, rem.args);
            if (!preloadedCalls.has(remKey)) preloadedCalls.set(remKey, { status: 'failure', error: outerTransportError });
          }
          break;
        }
      } catch (error) {
        const outcome = classifyReadError(error);
        if (outcome.state === 'pending' && outcome.errorKind === 'transport') {
          for (let j = offset; j < contracts.length; j += 1) {
            const rem = contracts[j]!;
            const remKey = callKey(rem.address, rem.functionName, rem.args);
            if (!preloadedCalls.has(remKey)) preloadedCalls.set(remKey, { status: 'failure', error });
          }
        }
        break;
      }
    }
  }

  // Pre-load known block timestamps from existing timestamped tables (launches/trades) grouped by chainId,
  // and dedupe RPC getBlock per (chainId, blockNumber).
  const blockTimestamps = new Map<string, bigint>();
  const pendingBlocksByChain = new Map<number, Set<string>>();
  for (const claim of claims) {
    if (claim.timestampReadState !== 'pending') continue;
    let set = pendingBlocksByChain.get(claim.chainId);
    if (!set) { set = new Set(); pendingBlocksByChain.set(claim.chainId, set); }
    set.add(claim.launchBlock.toString());
  }
  for (const [chainId, blockSet] of pendingBlocksByChain) {
    const blocks = [...blockSet];
    const rows = await db.$client.query<{ block_number: string; timestamp: string | number }>(
      `SELECT launch_block::text AS block_number, launch_timestamp AS timestamp
       FROM launches WHERE chain_id = $1 AND launch_block = ANY($2::bigint[]) AND launch_timestamp IS NOT NULL
       UNION
       SELECT block_number::text AS block_number, timestamp
       FROM trades WHERE chain_id = $1 AND block_number = ANY($2::bigint[])`,
      [chainId, blocks],
    ).catch(() => ({ rows: [] as { block_number: string; timestamp: string | number }[] }));
    for (const row of rows.rows) {
      const ts = Number(row.timestamp);
      if (Number.isSafeInteger(ts) && ts > 0) blockTimestamps.set(row.block_number, BigInt(ts));
    }
  }
  const inFlightBlocks = new Map<string, Promise<{ timestamp: bigint }>>();

  return {
    async readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly Address[]; blockNumber?: bigint }) {
      if (parameters.blockNumber === undefined) {
        const key = callKey(parameters.address, parameters.functionName, parameters.args);
        const hit = preloadedCalls.get(key);
        if (hit) {
          if (hit.status === 'success') return hit.result;
          throw hit.error ?? new Error(`Multicall failed for ${key}`);
        }
      }
      return client.readContract(parameters);
    },
    async getBlock({ blockNumber }) {
      const key = blockNumber.toString();
      const cached = blockTimestamps.get(key);
      if (cached !== undefined) return { timestamp: cached };
      let pending = inFlightBlocks.get(key);
      if (!pending) {
        pending = client.getBlock({ blockNumber }).then((block) => {
          blockTimestamps.set(key, block.timestamp);
          return block;
        }).finally(() => inFlightBlocks.delete(key));
        inFlightBlocks.set(key, pending);
      }
      return pending;
    },
  };
}

export function resolveMetadataBatchLimit(raw: string | undefined): number {
  const limit = raw === undefined ? 10 : Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid metadata batch limit');
  return limit;
}

interface MetadataEnrichmentReport {
  claimed: number;
  completed: number;
  pending: number;
  transportFailures: number;
  unknownFailures: number;
}

export async function enrichMetadataOnce(
  db: Database, envioPool: EnvioReadSource, client: MulticallCapableClient,
  now: Date, limit = 10,
): Promise<MetadataEnrichmentReport> {
  const claims = await claimDueMetadataLaunches(db, now, limit, 120_000);
  const batchClient = claims.length > 0 ? await buildBatchMetadataClient(db, client, claims) : client;
  let completed = 0;
  let pending = 0;
  let transportFailures = 0;
  let unknownFailures = 0;
  const concurrency = Math.max(1, Math.min(8, Number(process.env.METADATA_ENRICHMENT_CONCURRENCY ?? 6)));
  const corePendingByClaim = new Map<string, boolean>();
  const coreSavedClaims: ClaimedMetadataLaunch[] = [];

  // Pass 1: Core metadata (name/symbol/decimals; V1 graduation; V2 unknown quote asset) saved first,
  // before extended fields — finishCoreMetadataLaunch never clears the shared lease.
  await mapWithConcurrency(claims, concurrency, async (claim) => {
    const claimKey = `${claim.chainId}:${claim.tokenAddress}`;
    let corePending = false;
    if (claim.coreMetadataReadState === 'pending') {
      const core = claim.protocolVersion === 'v1'
        ? await readV1CoreMetadataOutcomes(batchClient, claim.tokenAddress as Address, claim.factoryAddress as Address)
        : await readV2CoreMetadataOutcomes(batchClient, claim.tokenAddress as Address, claim.quoteAssetAddress as Address, claim.quoteAssetSymbol === null);
      for (const outcome of [core.name, core.symbol, core.decimals, core.graduated, core.quoteAssetSymbol, core.quoteAssetDecimals]) {
        if (outcome.state === 'pending' && outcome.errorKind === 'transport') transportFailures++;
        if (outcome.state === 'pending' && outcome.errorKind === 'unknown') unknownFailures++;
      }
      const coreSaved = await finishCoreMetadataLaunch(db, claim, core, now);
      if (coreSaved) coreSavedClaims.push(claim);
      corePending = !coreSaved || [core.name, core.symbol, core.decimals, core.graduated, core.quoteAssetSymbol, core.quoteAssetDecimals]
        .some((outcome) => outcome.state === 'pending');
    }
    corePendingByClaim.set(claimKey, corePending);
  });

  // Batch-reprice ALL newly decimal-resolved launches in ONE Envio PK lookup pass instead of N serial calls.
  if (coreSavedClaims.length > 0) {
    const launchesToReprice = (await Promise.all(
      coreSavedClaims.map((claim) => lookupLaunch(db, claim.chainId, claim.tokenAddress)),
    )).filter((l): l is NonNullable<typeof l> => l !== null);
    if (launchesToReprice.length === 1) {
      await repriceNullPricedTrades(envioPool, db, launchesToReprice[0]!);
    } else if (launchesToReprice.length > 1) {
      await repriceNullPricedTradesBatch(envioPool, db, launchesToReprice);
    }
    for (const claim of coreSavedClaims) {
      await db.$client.query(
        'UPDATE launch_stats SET refresh_requested_at = now() WHERE chain_id = $1 AND token_address = $2',
        [claim.chainId, claim.tokenAddress],
      ).catch(() => {});
    }
    await notifyChanged(db, coreSavedClaims.map((claim) => ({
      kind: 'launch.changed' as const, chainId: claim.chainId, tokenAddress: claim.tokenAddress, refreshStats: true,
    })));
  }

  // Pass 2: Extended metadata + launch timestamp, releasing the shared lease atomically in finishMetadataLaunch.
  await mapWithConcurrency(claims, concurrency, async (claim) => {
    const claimKey = `${claim.chainId}:${claim.tokenAddress}`;
    const corePending = corePendingByClaim.get(claimKey) ?? false;
    const functions: ('logo' | 'description' | 'socials')[] = [];
    if (claim.logoReadState === 'pending') functions.push('logo');
    if (claim.descriptionReadState === 'pending') functions.push('description');
    if (claim.socialsReadState === 'pending') functions.push('socials');
    const extended = await readExtendedTokenMetadataOutcomes(batchClient, claim.tokenAddress as Address, functions);
    const timestamp: ReadOutcome<number> = claim.timestampReadState === 'pending'
      ? await readLaunchTimestamp(batchClient, claim.launchBlock) : { state: 'done', value: null };
    const results = { ...extended, timestamp };
    for (const outcome of [results.logo, results.description, results.socials, results.timestamp]) {
      if (outcome.state === 'pending' && outcome.errorKind === 'transport') transportFailures++;
      if (outcome.state === 'pending' && outcome.errorKind === 'unknown') unknownFailures++;
    }
    const saved = await finishMetadataLaunch(db, claim, results, now);
    if (saved && ((claim.logoReadState === 'pending' && results.logo.state === 'done' && results.logo.value !== null)
      || (claim.timestampReadState === 'pending' && results.timestamp.state === 'done' && results.timestamp.value !== null))) {
      await notifyChanged(db, [{ kind: 'launch.changed', chainId: claim.chainId, tokenAddress: claim.tokenAddress }]);
    }
    const stillPending = corePending || !saved
      || (claim.logoReadState === 'pending' && results.logo.state === 'pending')
      || (claim.descriptionReadState === 'pending' && results.description.state === 'pending')
      || (claim.socialsReadState === 'pending' && results.socials.state === 'pending')
      || (claim.timestampReadState === 'pending' && results.timestamp.state === 'pending');
    if (stillPending) pending++;
    else completed++;
  });
  return { claimed: claims.length, completed, pending, transportFailures, unknownFailures };
}

export async function enrichMetadataSafely(
  db: Database, envioPool: EnvioReadSource, client: ExtendedMetadataReadClient & BlockReadClient, now: Date,
  log: (event: { kind: string; claimed?: number; completed?: number; pending?: number;
    transportFailures?: number; unknownFailures?: number }) => void,
  limit = 10,
): Promise<void> {
  try {
    const result = await enrichMetadataOnce(db, envioPool, client, now, limit);
    log({ kind: 'enrichment_complete', ...result });
  } catch {
    // Errors can include provider URLs. Report only a fixed category here.
    log({ kind: 'enrichment_error' });
  }
}

export function startMetadataEnrichmentLoop(run: () => Promise<void>): { trigger(): void; stop(): Promise<void> } {
  let stopped = false;
  let active: Promise<void> | null = null;
  let pendingTrigger = false;
  const tick = (queueIfBusy = false) => {
    if (stopped) return;
    if (active) {
      if (queueIfBusy) pendingTrigger = true;
      return;
    }
    pendingTrigger = false;
    active = Promise.resolve().then(run).catch(() => { /* caller uses enrichMetadataSafely */ })
      .finally(() => {
        active = null;
        if (pendingTrigger && !stopped) tick(false);
      });
  };
  const interval = setInterval(() => tick(false), Number(process.env.METADATA_ENRICHMENT_TICK_MS ?? 60_000));
  tick(false);
  return {
    trigger: () => tick(true),
    async stop() {
      stopped = true;
      clearInterval(interval);
      if (active) await active;
    },
  };
}
