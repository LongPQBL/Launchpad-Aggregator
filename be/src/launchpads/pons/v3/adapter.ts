import { encodeAbiParameters, isAddress, keccak256, zeroAddress, type Address, type Hash } from 'viem';
import { venueKey } from '../../../domain/ids.js';
import type { Launch, Venue } from '../../../domain/types.js';
import type { ExtendedLaunchMetadata } from '../extendedMetadata.js';
import type { FactorySource } from '../sourceRegistry.js';

export const PONS_V3_DEFAULT_HOOK: Address = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc';
const DYNAMIC_FEE_FLAG = 0x800000;
const MAX_INT24 = 0x7fffff;

export interface V3LaunchEvent {
  tokenAddress: Address;
  deployerAddress: Address;
  pairToken: Address;
  factoryAddress: Address;
  hookAddress: Address;
  launchConfigId: bigint;
  positionId: bigint;
  startTick: number;
  blockNumber: bigint;
  transactionHash: Hash;
  sourceLogId: string;
}

export interface V3V4PoolEvidence {
  poolId: Hash;
  sourceLogId: string;
  sourceId: string;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function hydrateV3Launch(
  event: V3LaunchEvent,
  factory: FactorySource,
  metadata: { name: string; symbol: string; decimals: number } | null,
  quoteAsset: { address: Address; symbol: string | null; decimals: number | null },
  extended?: ExtendedLaunchMetadata,
): Launch {
  if (factory.version !== 'v3') throw new Error(`Expected v3 factory source, got ${factory.id}`);
  if (!sameAddress(event.factoryAddress, factory.factory)) {
    throw new Error(`V3 launch factory mismatch: ${event.factoryAddress} !== ${factory.factory}`);
  }
  if (!sameAddress(quoteAsset.address, event.pairToken)) {
    throw new Error(`V3 launch quote asset mismatch: ${quoteAsset.address} !== ${event.pairToken}`);
  }
  if (sameAddress(event.tokenAddress, event.pairToken)) {
    throw new Error('V3 launch token and quote asset cannot be identical');
  }
  return {
    chainId: factory.chainId,
    tokenAddress: event.tokenAddress.toLowerCase() as Address,
    name: metadata?.name ?? null,
    symbol: metadata?.symbol ?? null,
    tokenDecimals: metadata?.decimals ?? null,
    platform: factory.platform,
    protocolVersion: 'v3',
    sourceId: factory.id,
    sourceLogId: event.sourceLogId,
    factoryAddress: factory.factory.toLowerCase() as Address,
    deployerAddress: event.deployerAddress.toLowerCase() as Address,
    launchBlock: event.blockNumber,
    launchTxHash: event.transactionHash.toLowerCase() as Hash,
    quoteAsset: {
      address: quoteAsset.address.toLowerCase() as Address,
      symbol: quoteAsset.symbol,
      decimals: quoteAsset.decimals,
    },
    // Pons V3 launches directly onto Uniswap V4 (no bonding curve phase); matches Pons API `stage: "graduated"`.
    lifecycleStatus: 'graduated',
    v4PoolFee: null,
    v4TickSpacing: null,
    v4Hooks: event.hookAddress.toLowerCase() as Address,
    logoUri: extended?.logoUri ?? null,
    description: extended?.description ?? null,
    websiteUrl: extended?.websiteUrl ?? null,
    twitterUrl: extended?.twitterUrl ?? null,
    launchTimestamp: extended?.launchTimestamp ?? null,
  };
}

export function derivePonsV3V4PoolId(
  launch: Launch,
  terms: { fee: number; tickSpacing: number },
  hook: Address,
): Hash {
  const validFee = Number.isInteger(terms.fee) && terms.fee >= 0
    && (terms.fee <= 1_000_000 || terms.fee === DYNAMIC_FEE_FLAG);
  if (launch.protocolVersion !== 'v3' || !validFee || !Number.isInteger(terms.tickSpacing) || terms.tickSpacing <= 0 || terms.tickSpacing > MAX_INT24) {
    throw new Error('Invalid pons v3 V4 pool terms');
  }
  if (!isAddress(hook) || sameAddress(hook, zeroAddress)) {
    throw new Error('Invalid pons v3 V4 hook address');
  }
  const token = launch.tokenAddress.toLowerCase() as Address;
  const quote = launch.quoteAsset.address.toLowerCase() as Address;
  if (token === quote) throw new Error('V4 pool currencies must differ');
  const [currency0, currency1] = token < quote ? [token, quote] : [quote, token];
  return keccak256(encodeAbiParameters([
    { type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' },
  ], [currency0, currency1, terms.fee, terms.tickSpacing, hook.toLowerCase() as Address]));
}

export function openPonsV3V4Venue(
  launch: Launch,
  evidence: V3V4PoolEvidence,
  position: { blockNumber: bigint; logIndex: number },
): Venue {
  if (launch.protocolVersion !== 'v3') throw new Error('Expected pons v3 launch');
  if (!Number.isSafeInteger(position.logIndex) || position.logIndex < 0) {
    throw new Error('Invalid venue position');
  }
  return {
    id: venueKey(launch.chainId, 'v4_pool', evidence.poolId),
    chainId: launch.chainId,
    tokenAddress: launch.tokenAddress,
    kind: 'v4_pool',
    ref: evidence.poolId.toLowerCase(),
    sourceId: evidence.sourceId,
    sourceLogId: evidence.sourceLogId,
    effectiveFromBlock: position.blockNumber,
    effectiveFromLogIndex: position.logIndex,
    effectiveToBlock: null,
    effectiveToLogIndex: null,
    official: true,
  };
}
