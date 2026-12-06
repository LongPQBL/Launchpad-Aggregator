import { isAddress, zeroAddress, type Address, type Hash } from 'viem';
import { logKey } from '../domain/ids.js';
import type { Launch, Venue } from '../domain/types.js';
import type { ExtendedLaunchMetadata } from '../launchpads/pons/extendedMetadata.js';
import type { FactorySource } from '../launchpads/pons/sourceRegistry.js';
import {
  derivePonsV3V4PoolId,
  hydrateV3Launch,
  openPonsV3V4Venue,
  PONS_V3_DEFAULT_HOOK,
  type V3LaunchEvent,
  type V3V4PoolEvidence,
} from '../launchpads/pons/v3/adapter.js';
import type { EnvioRawV4InitializeRow } from './transformV4.js';

export interface EnvioRawLaunchV3Row {
  chainId: number;
  tokenAddress: string;
  deployerAddress: string;
  pairTokenAddress: string;
  factoryAddress: string;
  hookAddress?: string | null;
  launchConfigId: bigint;
  positionId: bigint;
  startTick: number;
  blockNumber: bigint;
  blockHash: string;
  txHash: string;
  logIndex: number;
}

export function envioRawLaunchV3ToEvent(row: EnvioRawLaunchV3Row): V3LaunchEvent {
  const rawHook = row.hookAddress && isAddress(row.hookAddress) && row.hookAddress.toLowerCase() !== zeroAddress
    ? row.hookAddress.toLowerCase() as Address
    : PONS_V3_DEFAULT_HOOK;
  return {
    tokenAddress: row.tokenAddress.toLowerCase() as Address,
    deployerAddress: row.deployerAddress.toLowerCase() as Address,
    pairToken: row.pairTokenAddress.toLowerCase() as Address,
    factoryAddress: row.factoryAddress.toLowerCase() as Address,
    hookAddress: rawHook,
    launchConfigId: row.launchConfigId,
    positionId: row.positionId,
    startTick: row.startTick,
    blockNumber: row.blockNumber,
    transactionHash: row.txHash.toLowerCase() as Hash,
    sourceLogId: logKey(row.chainId, row.blockHash.toLowerCase() as Hash, row.txHash.toLowerCase() as Hash, row.logIndex),
  };
}

export function hydrateV3LaunchFromEnvio(
  event: V3LaunchEvent,
  factory: FactorySource,
  metadata: { name: string; symbol: string; decimals: number } | null,
  quoteAsset: { address: Address; symbol: string | null; decimals: number | null },
  extended?: ExtendedLaunchMetadata,
): Launch {
  return hydrateV3Launch(event, factory, metadata, quoteAsset, extended);
}

/**
 * Verifies a Uniswap V4 `Initialize` event emitted inside the same transaction as a Pons V3
 * `TokenLaunchedInstant` launch. Re-derives the exact V4 `PoolId` hash from currencies, fee,
 * tickSpacing, and hook so an unrelated bundled Initialize can never masquerade as the official pool.
 */
export function verifyV3V4PoolFromEnvio(
  row: EnvioRawV4InitializeRow,
  launch: Launch,
  launchBlockHash: string | null,
): V3V4PoolEvidence | null {
  if (launch.protocolVersion !== 'v3') return null;
  if (row.txHash.toLowerCase() !== launch.launchTxHash.toLowerCase()) return null;
  if (launchBlockHash !== null && row.blockHash.toLowerCase() !== launchBlockHash.toLowerCase()) return null;
  const expectedHook = (launch.v4Hooks ?? PONS_V3_DEFAULT_HOOK).toLowerCase();
  if (!isAddress(row.hooks) || row.hooks.toLowerCase() === zeroAddress || row.hooks.toLowerCase() !== expectedHook) return null;
  let expectedId: Hash;
  try {
    expectedId = derivePonsV3V4PoolId(launch, { fee: row.fee, tickSpacing: row.tickSpacing }, expectedHook as Address);
  } catch {
    return null;
  }
  if (expectedId.toLowerCase() !== row.poolId.toLowerCase()) return null;
  const [expectedCurrency0, expectedCurrency1] = launch.tokenAddress.toLowerCase() < launch.quoteAsset.address.toLowerCase()
    ? [launch.tokenAddress, launch.quoteAsset.address]
    : [launch.quoteAsset.address, launch.tokenAddress];
  if (row.currency0.toLowerCase() !== expectedCurrency0.toLowerCase() || row.currency1.toLowerCase() !== expectedCurrency1.toLowerCase()) {
    return null;
  }
  const poolIdLower = row.poolId.toLowerCase() as Hash;
  return {
    poolId: poolIdLower,
    sourceLogId: `v4-init-${row.txHash.toLowerCase()}-${row.logIndex}`,
    sourceId: `pons-v3-v4:${poolIdLower}`,
  };
}

export function openV3V4Venue(launch: Launch, evidence: V3V4PoolEvidence, position: { blockNumber: bigint; logIndex: number }): Venue {
  return openPonsV3V4Venue(launch, evidence, position);
}
