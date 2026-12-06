import type { Address } from 'viem';
import { parseAbi } from 'viem';
import { classifyReadError } from '../launchpads/pons/extendedMetadata.js';
import { multiplyRationalByUsd } from './price.js';
import type { UsdPriceClient } from './usdPricing.js';

export const DEAD_ADDRESS: Address = '0x000000000000000000000000000000000000dEaD';

const erc20Abi = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
]);

export interface TokenSupplyInfo {
  totalSupply: bigint;
  circulatingSupply: bigint;
}

export async function readTotalSupply(client: UsdPriceClient, tokenAddress: Address, blockNumber?: bigint): Promise<bigint | null> {
  try {
    const result = await client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: 'totalSupply', ...(blockNumber === undefined ? {} : { blockNumber }) });
    return typeof result === 'bigint' ? result : null;
  } catch {
    return null;
  }
}

/**
 * Reads totalSupply and circulatingSupply (`totalSupply - balanceOf(0x...dEaD)`), matching Pons's
 * Market Cap definition (`price * circulatingSupply`) while keeping FDV as `price * totalSupply`.
 * Only falls back to `deadBalance = 0n` on a genuine contract revert/zero-data response; transient
 * RPC transport/rate-limit errors return `null` so burned tokens are never silently over-counted.
 */
export async function readSupplyInfo(client: UsdPriceClient, tokenAddress: Address, blockNumber?: bigint): Promise<TokenSupplyInfo | null> {
  const blockOpt = blockNumber === undefined ? {} : { blockNumber };
  const [totalOutcome, deadOutcome] = await Promise.all([
    Promise.resolve()
      .then(() => client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: 'totalSupply', ...blockOpt }))
      .then((value) => ({ ok: true as const, value }))
      .catch(() => ({ ok: false as const, value: null })),
    Promise.resolve()
      .then(() => client.readContract({ address: tokenAddress, abi: erc20Abi, functionName: 'balanceOf', args: [DEAD_ADDRESS], ...blockOpt }))
      .then((value) => ({ ok: true as const, revert: false as const, value }))
      .catch((error: unknown) => ({
        ok: false as const,
        revert: classifyReadError(error).state === 'done',
        value: null,
      })),
  ]);
  if (!totalOutcome.ok || typeof totalOutcome.value !== 'bigint' || totalOutcome.value < 0n) return null;
  if (!deadOutcome.ok && !deadOutcome.revert) return null;
  const deadBalance = deadOutcome.ok && typeof deadOutcome.value === 'bigint' && deadOutcome.value > 0n
    ? deadOutcome.value
    : 0n;
  const totalSupply = totalOutcome.value;
  const circulatingSupply = totalSupply > deadBalance ? totalSupply - deadBalance : 0n;
  return { totalSupply, circulatingSupply };
}

/**
 * Exact BigInt rational computation of `(totalSupply / 10^tokenDecimals) * (priceNum / priceDen) * quoteAssetUsdPrice`.
 * Avoids JS `Number(bigint)` overflow (> 2^1024), float precision loss, scientific notation, and sub-1e-18 zeroing.
 */
export function computeFdvUsd(totalSupply: bigint, tokenDecimals: number,
  priceNumeratorRaw: bigint | null, priceDenominatorRaw: bigint | null, quoteAssetUsdPrice: number | null): string | null {
  if (priceNumeratorRaw === null || priceDenominatorRaw === null || quoteAssetUsdPrice === null) return null;
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 36) return null;
  if (totalSupply < 0n || priceNumeratorRaw < 0n || priceDenominatorRaw <= 0n) return null;
  if (!Number.isFinite(quoteAssetUsdPrice) || quoteAssetUsdPrice <= 0) return null;
  const numerator = totalSupply * priceNumeratorRaw;
  const denominator = (10n ** BigInt(tokenDecimals)) * priceDenominatorRaw;
  return multiplyRationalByUsd(numerator, denominator, quoteAssetUsdPrice, 12);
}
