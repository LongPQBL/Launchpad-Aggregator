import { parseAbi, type Address } from 'viem';
import { DEFAULT_CHAIN_ID, getChainContracts } from '../chains/registry.js';
import type { UsdPriceClient } from '../market/usdPricing.js';

const LENS_GAS_LIMITS = [30_000_000n, 150_000_000n] as const;
const lensAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct PoolTVL { uint256 coreAmount0; uint256 coreAmount1; uint256 hookReserves0; uint256 hookReserves1; uint256 hookEffective0; uint256 hookEffective1; uint160 sqrtPriceX96; int24 tick; uint128 activeLiquidity; uint256 blockNumber; address statsProvider; uint16 hookPermissions; bool hasCustomAccounting; uint8 statsStatus; }',
  'function getPoolTVL(address manager, PoolKey key) view returns (PoolTVL result)',
]);

// Uniswap V4 hook permission flags that let a hook change what the pool's liquidity holds: beforeSwap, afterAddLiquidity and afterRemoveLiquidity may
// return a delta (a custom curve, liquidity kept in the hook). afterSwap may return a delta too, but that only moves the hook's own fee out of a swap
// and leaves the pool's liquidity positions on the standard curve.
const BEFORE_SWAP_RETURNS_DELTA = 1 << 3;
const AFTER_ADD_LIQUIDITY_RETURNS_DELTA = 1 << 1;
const AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA = 1 << 0;
const LIQUIDITY_CHANGING_FLAGS = BEFORE_SWAP_RETURNS_DELTA | AFTER_ADD_LIQUIDITY_RETURNS_DELTA | AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA;
const LIQUIDITY_DELTA_ONLY_FLAGS = AFTER_ADD_LIQUIDITY_RETURNS_DELTA | AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA;
// Audited V4 hooks whose `beforeSwapReturnsDelta` strictly deducts an input-side swap fee while
// keeping 100% of pool liquidity on the standard PoolManager curve (verified live on Robinhood Chain:
// hookReserves0/1 === 0n and hookEffective0/1 === 0n). Scoped by `chainId:hooksAddress` so adding
// future chains never inherits another chain's allowlist by address alone.
const AUDITED_FEE_ONLY_BEFORE_SWAP_HOOKS = new Set<string>([
  '4663:0xb496109611aafb4f4b3792fff19f7bc80e5d65cc', // PonsV3MemeHook on Robinhood Chain (4663)
]);

/**
 * The lens flags every hook that returns a delta as "custom accounting" and answers it with the hook's own reserves. The pool's core reserves still
 * describe it when the hook holds nothing of its own (all four hook figures are zero) and its only delta-returning permission is afterSwap (a fee
 * taken out of swaps, as the Pons V2 hook does), or it is an audited fee-only beforeSwap hook (Pons V3 MemeHook); any other case is left unanswered.
 */
function hasStandardAccounting(result: object, chainId: number, hooksAddress?: string): boolean {
  const value = result as { hasCustomAccounting?: unknown; hookPermissions?: unknown; hookReserves0?: unknown; hookReserves1?: unknown; hookEffective0?: unknown; hookEffective1?: unknown };
  if (value.hasCustomAccounting === false) return true;
  if (value.hasCustomAccounting !== true || typeof value.hookPermissions !== 'number') return false;
  const noOwnFunds = [value.hookReserves0, value.hookReserves1, value.hookEffective0, value.hookEffective1].every((figure) => figure === 0n);
  if (!noOwnFunds) return false;
  if ((value.hookPermissions & LIQUIDITY_CHANGING_FLAGS) === 0) return true;
  if (hooksAddress && AUDITED_FEE_ONLY_BEFORE_SWAP_HOOKS.has(`${chainId}:${hooksAddress.toLowerCase()}`)
    && (value.hookPermissions & LIQUIDITY_DELTA_ONLY_FLAGS) === 0) {
    return true;
  }
  return false;
}

export interface LensPoolKey { chainId?: number; currency0: string; currency1: string; fee: number; tick_spacing: number; hooks: string }
export interface LensSnapshot { blockNumber: bigint; coreAmount0: bigint; coreAmount1: bigint; sqrtPriceX96: bigint }

/** Core reserves + spot price of a V4 pool from the reserves lens at `atBlock` (default: the current block); null if unavailable or invalid. */
export async function readLensSnapshot(client: UsdPriceClient | undefined, catalog: LensPoolKey, atBlock?: bigint,
  onReadFailure?: () => void): Promise<LensSnapshot | null> {
  if (!client || (atBlock === undefined && !client.getBlockNumber)) return null;
  const chainId = catalog.chainId ?? client.chain?.id ?? DEFAULT_CHAIN_ID;
  if (client.chain !== undefined && client.chain.id !== chainId) return null;
  const contracts = getChainContracts(chainId);
  if (!contracts?.v4PoolManager || !contracts?.v4ReservesLens) return null;
  const blockNumber = atBlock ?? await client.getBlockNumber!().catch(() => { onReadFailure?.(); return null; });
  if (blockNumber === null) return null;
  // The lens walks the pool's initialized ticks, so a very fine tick spacing (1) can need far more than 30M gas.
  // Try the cheap limit first and retry once with a larger one; a pool that still reverts is unavailable.
  for (const gas of LENS_GAS_LIMITS) {
    const snapshot = await readLensOnce(client, chainId, contracts.v4PoolManager, contracts.v4ReservesLens, catalog, blockNumber, gas);
    if (snapshot !== undefined) return snapshot;
  }
  onReadFailure?.();
  return null;
}

/** undefined = the call itself failed (retry with more gas); null = it answered but the pool is not standard/valid. */
async function readLensOnce(client: UsdPriceClient, chainId: number, poolManager: Address, reservesLens: Address, catalog: LensPoolKey,
  blockNumber: bigint, gas: bigint): Promise<LensSnapshot | null | undefined> {
  try {
    const result = await client.readContract({ address: reservesLens, abi: lensAbi, functionName: 'getPoolTVL',
      args: [poolManager, { currency0: catalog.currency0 as Address, currency1: catalog.currency1 as Address,
        fee: catalog.fee, tickSpacing: catalog.tick_spacing, hooks: catalog.hooks as Address }],
      blockNumber, gas });
    if (!result || typeof result !== 'object' || !('coreAmount0' in result) || !('coreAmount1' in result)
      || !('sqrtPriceX96' in result) || !('hasCustomAccounting' in result)
      || typeof result.coreAmount0 !== 'bigint' || typeof result.coreAmount1 !== 'bigint'
      || typeof result.sqrtPriceX96 !== 'bigint' || result.coreAmount0 < 0n || result.coreAmount1 < 0n
      || result.sqrtPriceX96 <= 0n || !hasStandardAccounting(result, chainId, catalog.hooks)) return null;
    return { blockNumber, coreAmount0: result.coreAmount0, coreAmount1: result.coreAmount1, sqrtPriceX96: result.sqrtPriceX96 };
  } catch { return undefined; }
}
