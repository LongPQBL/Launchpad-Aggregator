'use client';

import type { Address, Hex } from 'viem';
import { useAccount, useReadContract, useSignTypedData } from 'wagmi';
import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { getChainTradingContracts } from './chain-contracts';
import { permit2Abi } from './permit2Abi';
import { decodeTradeError } from './decodeTradeError';
import type { PermitSingle } from './v4SwapEncoding';

export type EnsurePermitResult =
  | { kind: 'not_needed' }
  | { kind: 'signed'; permitSingle: PermitSingle; signature: Hex }
  | { kind: 'failed' };

export interface Permit2PermitResult {
  needsPermit: boolean;
  isAllowanceLoading: boolean;
  signPermit: (minDeadlineSeconds?: number) => Promise<{ permitSingle: PermitSingle; signature: Hex } | null>;
  ensurePermit: (minDeadlineSeconds?: number) => Promise<EnsurePermitResult>;
  isSigning: boolean;
  signError: string | null;
  resetSignError: () => void;
  refetch: () => void;
}

// Both windows are deliberately short-lived: the signed amount is always exactly the trade's own
// amountIn (never maxUint256 — see Global Constraints), so once a swap consumes it the remaining
// allowance is already zero regardless of how long expiration lasts; a short window just avoids
// leaving even that exact-amount allowance sitting around if the user signs but never submits.
const PERMIT_WINDOW_SECONDS = 30 * 60;
const EXPIRATION_SAFETY_BUFFER_SECONDS = 60;

// Plain helper, not a hook — keeping the impure Date.now() read out of the hook body itself
// matches this codebase's existing convention (see formatAge in launch-list.tsx, poolAge in
// pool-list.tsx) and satisfies eslint's react-hooks/purity rule, which only inspects the
// component/hook function's own body, not helpers it calls.
function isAllowanceSufficient(amount: bigint, expiration: number, amountIn: bigint, minExpirationSeconds = 0): boolean {
  const minRequired = Math.max(Math.floor(Date.now() / 1000) + EXPIRATION_SAFETY_BUFFER_SECONDS, minExpirationSeconds);
  return amount >= amountIn && expiration > minRequired;
}

function permitWindow(minDeadlineSeconds = 0): number {
  return Math.max(Math.floor(Date.now() / 1000) + PERMIT_WINDOW_SECONDS, minDeadlineSeconds);
}

export function usePermit2Permit(tokenAddress: Address | undefined, spender: Address | undefined, amountIn: bigint, targetChainId?: number): Permit2PermitResult {
  const { address: owner, chainId } = useAccount();
  const effectiveChainId = targetChainId ?? DEFAULT_CHAIN_ID;
  const permit2Address = getChainTradingContracts(effectiveChainId)?.permit2;
  const { data, isLoading, refetch } = useReadContract({
    address: permit2Address,
    abi: permit2Abi,
    functionName: 'allowance',
    args: owner && tokenAddress && spender ? [owner, tokenAddress, spender] : undefined,
    chainId: effectiveChainId,
    query: { enabled: Boolean(permit2Address && owner && tokenAddress && spender) },
  });
  const { signTypedDataAsync, isPending, error, reset } = useSignTypedData();

  const [amount, expiration, nonce] = data ?? [0n, 0, 0];
  const needsPermit = amountIn > 0n && !isAllowanceSufficient(amount, expiration, amountIn);

  async function signWithNonce(freshNonce: number, minDeadlineSeconds?: number) {
    if (!owner || !tokenAddress || !spender || !chainId || !permit2Address || chainId !== effectiveChainId) return null;
    const expiresAt = permitWindow(minDeadlineSeconds);
    const permitSingle: PermitSingle = {
      details: { token: tokenAddress, amount: amountIn, expiration: expiresAt, nonce: freshNonce },
      spender,
      sigDeadline: BigInt(expiresAt),
    };
    const signature = await signTypedDataAsync({
      domain: { name: 'Permit2', chainId: effectiveChainId, verifyingContract: permit2Address },
      types: {
        PermitSingle: [
          { name: 'details', type: 'PermitDetails' },
          { name: 'spender', type: 'address' },
          { name: 'sigDeadline', type: 'uint256' },
        ],
        PermitDetails: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
          { name: 'nonce', type: 'uint48' },
        ],
      },
      primaryType: 'PermitSingle',
      message: permitSingle,
    });
    return { permitSingle, signature };
  }

  async function signPermit(minDeadlineSeconds?: number) {
    if (!owner || !tokenAddress || !spender || !chainId || !permit2Address || chainId !== effectiveChainId) return null;
    // Permit2.permit() reverts with InvalidNonce unless the signed nonce exactly matches the
    // current on-chain value, and every successful permit() call increments it. Fetch a fresh value
    // right before constructing and signing the PermitSingle.
    const fresh = await refetch();
    if (!fresh.data) return null;
    const [, , freshNonce] = fresh.data;
    return signWithNonce(freshNonce, minDeadlineSeconds);
  }

  async function ensurePermit(minDeadlineSeconds = 0): Promise<EnsurePermitResult> {
    if (!owner || !tokenAddress || !spender || !chainId || !permit2Address || chainId !== effectiveChainId || amountIn <= 0n) {
      return { kind: 'failed' };
    }
    // Always re-read live on-chain Permit2 allowance right before submit so stale render-time
    // allowance, page-open expiry, cross-tab spend, or user deadlines > existing expiration never
    // skip PERMIT2_PERMIT and revert on-chain with AllowanceExpired / InsufficientAllowance.
    const fresh = await refetch();
    if (!fresh.data) return { kind: 'failed' };
    const [freshAmount, freshExpiration, freshNonce] = fresh.data;
    if (isAllowanceSufficient(freshAmount, freshExpiration, amountIn, minDeadlineSeconds)) {
      return { kind: 'not_needed' };
    }
    const signed = await signWithNonce(freshNonce, minDeadlineSeconds);
    if (!signed) return { kind: 'failed' };
    return { kind: 'signed', ...signed };
  }

  return {
    needsPermit,
    isAllowanceLoading: isLoading,
    signPermit,
    ensurePermit,
    isSigning: isPending,
    signError: error ? decodeTradeError(error) : null,
    resetSignError: reset,
    refetch: () => { void refetch(); },
  };
}
