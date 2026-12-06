import { decodeEventLog, parseAbi, toEventSelector, zeroAddress, type Address, type Hash } from 'viem';
import { logKey, venueKey } from '../../../domain/ids.js';
import type { IndexBatch, Launch, LifecycleStatus, QuoteAsset, RawLog, Trade, Venue } from '../../../domain/types.js';
import { mapWithConcurrency, RPC_FETCH_CONCURRENCY } from '../../../indexer/concurrency.js';
import type { GetBlocksData } from '../../../indexer/blockData.js';
import type { FactorySource } from '../sourceRegistry.js';
import type { RpcLog } from '../v1/adapter.js';
import type { ExtendedLaunchMetadata } from '../extendedMetadata.js';
import { curveBuyEvent, curveBuybackEvent, curveSellEvent, v2FactoryStateAbi, v2LaunchEvent } from './abi.js';
import type { CurveReserves } from './curve.js';

export interface V2LaunchRecord { token: Address; curve: Address; deployer: Address; pairToken: Address; poolFee: number; tickSpacing: number; phase: 0 | 1 | 2 | 3; exists: boolean }
export interface V2LaunchEvent { tokenAddress: Address; curveAddress: Address; deployerAddress: Address; pairToken: Address; blockNumber: bigint; transactionHash: Hash; sourceLogId: string }
export interface V2LaunchWithVenue { launch: Launch; venue: Venue }
export interface V2QuoteClient { readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string }): Promise<unknown> }
export interface V2ReadClient { readContract(parameters: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly Address[]; blockNumber?: bigint }): Promise<unknown> }

const erc20MetadataAbi = parseAbi(['function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

export function decodeV2Launch(log: RpcLog, factory: FactorySource): V2LaunchEvent {
  if (factory.version !== 'v2' || !same(log.address, factory.factory)) throw new Error('Log does not match the pons v2 factory');
  if (log.topics[0] !== factory.launchTopic) throw new Error('Log is not a pons v2 launch');
  const decoded = decodeEventLog({ abi: [v2LaunchEvent], data: log.data, topics: [log.topics[0], ...log.topics.slice(1)], strict: true });
  return {
    tokenAddress: decoded.args.token.toLowerCase() as Address,
    curveAddress: decoded.args.curve.toLowerCase() as Address,
    deployerAddress: decoded.args.deployer.toLowerCase() as Address,
    pairToken: decoded.args.pairToken.toLowerCase() as Address,
    blockNumber: log.blockNumber,
    transactionHash: log.transactionHash,
    sourceLogId: logKey(factory.chainId, log.blockHash, log.transactionHash, log.logIndex),
  };
}

export function phaseToLifecycle(phase: 0 | 1 | 2 | 3): LifecycleStatus {
  switch (phase) {
    case 0: return 'trading';
    case 1: return 'swept';
    case 2: return 'graduated';
    case 3: return 'rescued';
  }
}

// metadata is null when not yet known (a near-realtime-synced launch awaiting its bounded
// core-metadata enrichment job — see be/src/launchpads/pons/coreMetadata.ts); quoteAsset.symbol/
// decimals are independently nullable for an unresolved real ERC20 pair token.
export function hydrateV2Launch(event: V2LaunchEvent, factory: FactorySource, record: V2LaunchRecord,
  metadata: { name: string; symbol: string; decimals: number } | null, quoteAsset: QuoteAsset,
  extended?: ExtendedLaunchMetadata): V2LaunchWithVenue {
  if (!record.exists || !same(record.token, event.tokenAddress) || !same(record.curve, event.curveAddress)
    || !same(record.deployer, event.deployerAddress) || !same(record.pairToken, event.pairToken)) {
    throw new Error('Pons v2 launch record does not match factory event');
  }
  if (!same(quoteAsset.address, event.pairToken)) throw new Error('Quote asset does not match pons v2 factory event');
  const launch: Launch = {
    chainId: factory.chainId, tokenAddress: event.tokenAddress, name: metadata?.name ?? null, symbol: metadata?.symbol ?? null,
    tokenDecimals: metadata?.decimals ?? null, platform: 'pons', protocolVersion: 'v2', sourceId: factory.id,
    sourceLogId: event.sourceLogId, factoryAddress: factory.factory, deployerAddress: event.deployerAddress,
    launchBlock: event.blockNumber, launchTxHash: event.transactionHash, quoteAsset,
    lifecycleStatus: 'trading',
    v4PoolFee: record.poolFee, v4TickSpacing: record.tickSpacing,
    logoUri: extended?.logoUri ?? null,
    description: extended?.description ?? null,
    websiteUrl: extended?.websiteUrl ?? null,
    twitterUrl: extended?.twitterUrl ?? null,
    launchTimestamp: extended?.launchTimestamp ?? null,
  };
  const venue: Venue = {
    id: venueKey(factory.chainId, 'curve', event.curveAddress), chainId: factory.chainId,
    tokenAddress: event.tokenAddress, kind: 'curve', ref: event.curveAddress, sourceId: factory.id,
    sourceLogId: event.sourceLogId, effectiveFromBlock: event.blockNumber, effectiveToBlock: null, official: true,
  };
  return { launch, venue };
}

// Return type is deliberately a precise non-nullable shape, not the shared QuoteAsset domain type:
// this function always either resolves real values or throws, independent of QuoteAsset's own
// nullable-for-deferred-enrichment fields (a caller choosing to skip this call supplies null itself).
export async function resolveV2QuoteAsset(pairToken: Address, client: V2QuoteClient): Promise<{ address: Address; symbol: string; decimals: number }> {
  if (same(pairToken, zeroAddress)) return { address: zeroAddress, symbol: 'ETH', decimals: 18 };
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: pairToken, abi: erc20MetadataAbi, functionName: 'symbol' }),
    client.readContract({ address: pairToken, abi: erc20MetadataAbi, functionName: 'decimals' }),
  ]);
  if (typeof symbol !== 'string' || !symbol || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('Invalid pons v2 quote asset metadata');
  }
  return { address: pairToken, symbol, decimals };
}

export async function readV2TokenMetadata(client: V2QuoteClient, token: Address): Promise<{ name: string; symbol: string; decimals: number }> {
  const [name, symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20MetadataAbi, functionName: 'name' }),
    client.readContract({ address: token, abi: erc20MetadataAbi, functionName: 'symbol' }),
    client.readContract({ address: token, abi: erc20MetadataAbi, functionName: 'decimals' }),
  ]);
  if (typeof name !== 'string' || typeof symbol !== 'string' || typeof decimals !== 'number'
    || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('Invalid pons v2 token metadata');
  return { name, symbol, decimals };
}

export async function readV2LaunchRecord(client: V2ReadClient, factory: Address, token: Address, blockNumber?: bigint): Promise<V2LaunchRecord> {
  const result = await client.readContract({
    address: factory, abi: v2FactoryStateAbi, functionName: 'getLaunchedToken', args: [token],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid pons v2 factory launch record');
  const value = result as Record<string, unknown>;
  if (typeof value.token !== 'string' || typeof value.curve !== 'string' || typeof value.deployer !== 'string'
    || typeof value.pairToken !== 'string' || typeof value.poolFee !== 'number' || typeof value.tickSpacing !== 'number'
    || ![0, 1, 2, 3].includes(value.phase as number) || typeof value.exists !== 'boolean') {
    throw new Error('Invalid pons v2 factory launch record');
  }
  return { token: value.token as Address, curve: value.curve as Address, deployer: value.deployer as Address,
    pairToken: value.pairToken as Address, poolFee: value.poolFee, tickSpacing: value.tickSpacing,
    phase: value.phase as 0 | 1 | 2 | 3, exists: value.exists };
}

export async function readV2Phase(client: V2ReadClient, factory: Address, token: Address, blockNumber?: bigint): Promise<0 | 1 | 2 | 3> {
  return (await readV2LaunchRecord(client, factory, token, blockNumber)).phase;
}

function isValidDecimals(decimals: number | null): decimals is number {
  return decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;
}

export function curveTradeExecutionPrice(
  quoteAmountRaw: bigint,
  tokenAmountRaw: bigint,
  tokenDecimals: number | null,
  quoteDecimals: number | null,
): { priceNumeratorRaw: bigint; priceDenominatorRaw: bigint } | null {
  if (!isValidDecimals(tokenDecimals) || !isValidDecimals(quoteDecimals) || quoteAmountRaw <= 0n || tokenAmountRaw <= 0n) return null;
  return {
    priceNumeratorRaw: quoteAmountRaw * 10n ** BigInt(tokenDecimals),
    priceDenominatorRaw: tokenAmountRaw * 10n ** BigInt(quoteDecimals),
  };
}

export function decodeCurveTrade(log: RpcLog, launch: Launch, venue: Venue, timestamp: number, traderAddress: Address, verifiedPostTradeReserves?: CurveReserves): Trade {
  if (launch.protocolVersion !== 'v2' || venue.kind !== 'curve' || !venue.official || !same(log.address, venue.ref as Address)
    || venue.chainId !== launch.chainId || !same(venue.tokenAddress, launch.tokenAddress)) {
    throw new Error('Log is not from the official pons v2 curve');
  }
  const topic = log.topics[0];
  let side: 'buy' | 'sell';
  let tokenAmountRaw: bigint;
  let quoteAmountRaw: bigint;
  let sourceEvent: string;
  if (topic === toEventSelector(curveBuyEvent)) {
    const decoded = decodeEventLog({ abi: [curveBuyEvent], data: log.data, topics: [topic, ...log.topics.slice(1)], strict: true });
    side = 'buy'; tokenAmountRaw = decoded.args.tokensOut; quoteAmountRaw = decoded.args.quoteIn; sourceEvent = 'CurveBuy';
  } else if (topic === toEventSelector(curveSellEvent)) {
    const decoded = decodeEventLog({ abi: [curveSellEvent], data: log.data, topics: [topic, ...log.topics.slice(1)], strict: true });
    side = 'sell'; tokenAmountRaw = decoded.args.tokensIn; quoteAmountRaw = decoded.args.quoteOut; sourceEvent = 'CurveSell';
  } else throw new Error('Log is not a pons v2 curve trade');
  if (tokenAmountRaw <= 0n || quoteAmountRaw <= 0n) throw new Error('Invalid pons v2 curve trade amounts');
  if (verifiedPostTradeReserves && (verifiedPostTradeReserves.quote <= 0n || verifiedPostTradeReserves.token <= 0n)) {
    throw new Error('Invalid verified curve reserves');
  }
  const decimalsKnown = isValidDecimals(launch.tokenDecimals) && isValidDecimals(launch.quoteAsset.decimals);
  const executionPrice = verifiedPostTradeReserves
    ? null
    : curveTradeExecutionPrice(quoteAmountRaw, tokenAmountRaw, launch.tokenDecimals, launch.quoteAsset.decimals);
  return {
    chainId: launch.chainId, tokenAddress: launch.tokenAddress, venueId: venue.id, blockNumber: log.blockNumber,
    blockHash: log.blockHash, txHash: log.transactionHash, logIndex: log.logIndex, timestamp, side, tokenAmountRaw,
    quoteAmountRaw, quoteAssetAddress: launch.quoteAsset.address, sourceEvent,
    activityKind: 'user_trade',
    priceNumeratorRaw: verifiedPostTradeReserves && decimalsKnown
      ? verifiedPostTradeReserves.quote * 10n ** BigInt(launch.tokenDecimals!)
      : (executionPrice?.priceNumeratorRaw ?? null),
    priceDenominatorRaw: verifiedPostTradeReserves && decimalsKnown
      ? verifiedPostTradeReserves.token * 10n ** BigInt(launch.quoteAsset.decimals!)
      : (executionPrice?.priceDenominatorRaw ?? null),
    traderAddress: traderAddress.toLowerCase() as Address,
  };
}

export function decodeCurveBuyback(log: RpcLog, launch: Launch, venue: Venue, timestamp: number, traderAddress: Address, verifiedPostTradeReserves?: CurveReserves): Trade {
  if (launch.protocolVersion !== 'v2' || venue.kind !== 'curve' || !venue.official || !same(log.address, venue.ref as Address)
    || venue.chainId !== launch.chainId || !same(venue.tokenAddress, launch.tokenAddress)
    || log.topics[0] !== toEventSelector(curveBuybackEvent)) {
    throw new Error('Log is not from the official pons v2 curve buyback');
  }
  const decoded = decodeEventLog({ abi: [curveBuybackEvent], data: log.data, topics: [log.topics[0], ...log.topics.slice(1)], strict: true });
  if (decoded.args.quoteSpent <= 0n || decoded.args.tokensLocked <= 0n) throw new Error('Invalid pons v2 curve buyback amounts');
  if (verifiedPostTradeReserves && (verifiedPostTradeReserves.quote <= 0n || verifiedPostTradeReserves.token <= 0n)) {
    throw new Error('Invalid verified curve reserves');
  }
  const decimalsKnown = isValidDecimals(launch.tokenDecimals) && isValidDecimals(launch.quoteAsset.decimals);
  return {
    chainId: launch.chainId, tokenAddress: launch.tokenAddress, venueId: venue.id, blockNumber: log.blockNumber,
    blockHash: log.blockHash, txHash: log.transactionHash, logIndex: log.logIndex, timestamp, side: 'buy',
    tokenAmountRaw: decoded.args.tokensLocked, quoteAmountRaw: decoded.args.quoteSpent,
    quoteAssetAddress: launch.quoteAsset.address, sourceEvent: 'BuybackLocked', activityKind: 'protocol_buyback',
    priceNumeratorRaw: verifiedPostTradeReserves && decimalsKnown
      ? verifiedPostTradeReserves.quote * 10n ** BigInt(launch.tokenDecimals!) : null,
    priceDenominatorRaw: verifiedPostTradeReserves && decimalsKnown
      ? verifiedPostTradeReserves.token * 10n ** BigInt(launch.quoteAsset.decimals!) : null,
    traderAddress: traderAddress.toLowerCase() as Address,
  };
}

function toRawLog(log: RpcLog, chainId: number, sourceId: string): RawLog {
  return { chainId, sourceId, blockNumber: log.blockNumber, blockHash: log.blockHash, txHash: log.transactionHash,
    logIndex: log.logIndex, address: log.address, topics: log.topics, data: log.data };
}

export async function decodeV2FactoryBatch(logs: readonly RpcLog[], factory: FactorySource,
  loadState: (event: V2LaunchEvent) => Promise<{ record: V2LaunchRecord; metadata: { name: string; symbol: string; decimals: number }; quoteAsset: QuoteAsset }>): Promise<IndexBatch> {
  const events = logs.map((log) => decodeV2Launch(log, factory));
  const states = await mapWithConcurrency(events, RPC_FETCH_CONCURRENCY, loadState);
  const rawLogs: RawLog[] = [];
  const launches: Launch[] = [];
  const venues: Venue[] = [];
  for (let i = 0; i < logs.length; i++) {
    const result = hydrateV2Launch(events[i], factory, states[i].record, states[i].metadata, states[i].quoteAsset);
    rawLogs.push(toRawLog(logs[i], factory.chainId, factory.id));
    launches.push(result.launch);
    venues.push(result.venue);
  }
  return { rawLogs, launches, venues, trades: [], transitions: [] };
}

export async function decodeV2CurveBatch(logs: readonly RpcLog[], sourceId: string,
  contexts: ReadonlyMap<string, V2LaunchWithVenue>, getBlocksData: GetBlocksData): Promise<IndexBatch> {
  const resolved = logs.map((log) => {
    const context = contexts.get(log.address.toLowerCase());
    if (!context) throw new Error(`Unknown pons v2 curve: ${log.address}`);
    const isTradeEvent = log.topics[0] === toEventSelector(curveBuyEvent) || log.topics[0] === toEventSelector(curveSellEvent)
      || log.topics[0] === toEventSelector(curveBuybackEvent);
    return { log, context, isTradeEvent };
  });
  const tradeItems = resolved.filter((item) => item.isTradeEvent);
  const uniqueBlocks = [...new Set(tradeItems.map((item) => item.log.blockNumber))];
  const blocks = await getBlocksData(uniqueBlocks);
  const rawLogs: RawLog[] = [];
  const trades: Trade[] = [];
  for (const { log, context, isTradeEvent } of resolved) {
    rawLogs.push(toRawLog(log, context.launch.chainId, sourceId));
    if (!isTradeEvent) continue;
    const data = blocks.get(log.blockNumber)!;
    const trader = data.traders.get(log.transactionHash)!;
    trades.push(log.topics[0] === toEventSelector(curveBuybackEvent)
      ? decodeCurveBuyback(log, context.launch, context.venue, data.timestamp, trader)
      : decodeCurveTrade(log, context.launch, context.venue, data.timestamp, trader));
  }
  return { rawLogs, launches: [], venues: [], trades, transitions: [] };
}
