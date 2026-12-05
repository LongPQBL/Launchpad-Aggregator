'use client';

import { useEffect, useRef, useState } from 'react';
import type { Address, Hash } from 'viem';
import { useAccount, useSendCalls, useWaitForCallsStatus, useWaitForTransactionReceipt, useWriteContract } from 'wagmi';
import { DEFAULT_CHAIN_ID } from '@/api/chains';
import { decodeTradeError } from './decodeTradeError';

export type TradeSubmissionStatus = 'idle' | 'pending' | 'confirming' | 'confirmed' | 'failed';

export interface TradeCall {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
}

// Only paymasterService is wired today (see use-paymaster-capability.ts/paymasterConfig.ts) —
// kept as a loose record rather than viem's own capabilities type so this file doesn't need to
// know about every EIP-5792 capability a future caller might add here.
export type TradeSendCallsCapabilities = Record<string, unknown>;

export interface TradeSubmission {
  submit: (call: TradeCall, options?: { onSuccess?: () => void }) => void;
  submitBatch: (calls: readonly TradeCall[], options?: { onSuccess?: () => void }, capabilities?: TradeSendCallsCapabilities) => void;
  status: TradeSubmissionStatus;
  txHash: Hash | undefined;
  errorMessage: string | null;
}

const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

function validTxHash(value: unknown): Hash | undefined {
  return typeof value === 'string' && TX_HASH_PATTERN.test(value) ? (value as Hash) : undefined;
}

interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

async function verifyLiveWalletState(
  connector: { getProvider?: () => Promise<unknown> } | undefined,
  expectedAddress: Address | undefined,
  expectedChainId: number,
): Promise<string | null> {
  if (!connector?.getProvider) return null;
  let rawProvider: unknown;
  try {
    rawProvider = await connector.getProvider();
  } catch {
    return 'Unable to reach the connected wallet — please reconnect and try again.';
  }
  const provider = rawProvider as Eip1193Provider | null | undefined;
  if (!provider || typeof provider.request !== 'function') return null;

  try {
    const [accounts, chainIdHex] = await Promise.all([
      provider.request({ method: 'eth_accounts' }),
      provider.request({ method: 'eth_chainId' }),
    ]);
    const activeAccount = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0] : null;
    if (!expectedAddress || !activeAccount || activeAccount.toLowerCase() !== expectedAddress.toLowerCase()) {
      return 'Connected wallet account changed — please reconnect and retry.';
    }
    if (typeof chainIdHex !== 'string' && typeof chainIdHex !== 'number') {
      return 'Unable to verify the active wallet network — please switch networks and retry.';
    }
    if (BigInt(chainIdHex) !== BigInt(expectedChainId)) {
      return 'Wallet switched to a different network — switch back before submitting.';
    }
    return null;
  } catch {
    return 'Unable to verify active wallet account and network — please retry.';
  }
}

export function useTradeSubmission(targetChainId: number = DEFAULT_CHAIN_ID): TradeSubmission {
  const { address: walletAddress, chainId: walletChainId, isConnected, connector } = useAccount();
  // Tracks which of submit()/submitBatch() was most recently called, so status/txHash/errorMessage
  // read the right underlying hook's state.
  const [mode, setMode] = useState<'single' | 'batch'>('single');
  const [isVerifyingPreSign, setIsVerifyingPreSign] = useState(false);
  const [preSignError, setPreSignError] = useState<string | null>(null);
  const [dispatchTick, setDispatchTick] = useState(0);
  // Synchronous re-entrancy lock so two clicks in the same render frame cannot dispatch duplicate txs.
  const inFlightRef = useRef(false);

  const { writeContract, status: writeStatus, error: writeError, data: writeHash, reset: resetWrite } = useWriteContract();
  const safeWriteHash = validTxHash(writeHash);
  const { status: receiptStatus, error: receiptError } = useWaitForTransactionReceipt({
    hash: safeWriteHash,
    chainId: targetChainId,
    query: { enabled: Boolean(safeWriteHash) },
  });

  const { sendCalls, status: sendStatus, error: sendError, data: sendData, reset: resetSend } = useSendCalls();
  const { data: callsStatus, error: callsStatusError } = useWaitForCallsStatus({ id: sendData?.id, query: { enabled: Boolean(sendData?.id) } });

  // Reset stale submission state when the connected account, chain, or connection status changes
  // so a newly connected account never inherits another account's tx hash or stays blocked by isSubmitting.
  const sessionKey = `${walletAddress?.toLowerCase() ?? ''}:${walletChainId ?? ''}:${isConnected ? 1 : 0}:${targetChainId}`;
  const prevSessionRef = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionRef.current !== sessionKey) {
      prevSessionRef.current = sessionKey;
      inFlightRef.current = false;
      resetWrite?.();
      resetSend?.();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear stale single/batch mode and pre-sign state on account/chain change
      setMode('single');
      setIsVerifyingPreSign(false);
      setPreSignError(null);
    }
  }, [sessionKey, resetWrite, resetSend]);

  let status: TradeSubmissionStatus = 'idle';
  let txHash: Hash | undefined;
  let errorMessage: string | null = null;

  if (preSignError) {
    status = 'failed';
    errorMessage = preSignError;
  } else if (isVerifyingPreSign) {
    status = 'pending';
  } else if (mode === 'batch') {
    const batchReverted = Boolean(callsStatus?.receipts?.some((r) => (r as { status?: string }).status === 'reverted'));
    if (sendStatus === 'pending') status = 'pending';
    else if (sendStatus === 'error') status = 'failed';
    else if (sendStatus === 'success') {
      if (callsStatus?.status === 'success' && !batchReverted) status = 'confirmed';
      else if (callsStatus?.status === 'failure' || batchReverted) status = 'failed';
      // The status query itself can error out (e.g. time out) before ever resolving a status —
      // without this, that case reads as "still confirming" forever, leaving the button stuck
      // disabled until the page is reloaded.
      else if (callsStatusError) status = 'failed';
      else status = 'confirming';
    }
    txHash = validTxHash(callsStatus?.receipts?.[callsStatus.receipts.length - 1]?.transactionHash);
    const reportedError = callsStatusError ?? sendError;
    errorMessage = reportedError ? decodeTradeError(reportedError) : (batchReverted ? 'Transaction reverted on-chain.' : null);
  } else {
    const invalidWriteHash = writeStatus === 'success' && !safeWriteHash;
    if (writeStatus === 'pending') status = 'pending';
    else if (writeStatus === 'error' || invalidWriteHash) status = 'failed';
    else if (writeStatus === 'success') status = receiptStatus === 'success' ? 'confirmed' : receiptStatus === 'error' ? 'failed' : 'confirming';
    txHash = safeWriteHash;
    const reportedError = receiptError ?? writeError;
    errorMessage = invalidWriteHash
      ? 'Wallet returned an invalid transaction hash.'
      : (reportedError ? decodeTradeError(reportedError) : null);
  }

  useEffect(() => {
    if (!isVerifyingPreSign && status !== 'pending' && status !== 'confirming') {
      inFlightRef.current = false;
    }
  }, [status, isVerifyingPreSign, dispatchTick]);

  function dispatchWithPreSignCheck(
    nextMode: 'single' | 'batch',
    dispatch: () => void,
  ) {
    if (walletChainId !== targetChainId || inFlightRef.current || status === 'pending' || status === 'confirming') return;
    inFlightRef.current = true;
    setDispatchTick((n) => n + 1);
    setPreSignError(null);
    if (nextMode === 'single') resetSend?.();
    else resetWrite?.();
    setMode(nextMode);

    if (!connector?.getProvider) {
      try {
        dispatch();
      } catch (err) {
        inFlightRef.current = false;
        setPreSignError(decodeTradeError(err));
      }
      return;
    }

    const capturedSession = sessionKey;
    setIsVerifyingPreSign(true);
    void verifyLiveWalletState(connector, walletAddress, targetChainId).then((guardError) => {
      if (prevSessionRef.current !== capturedSession) return;
      if (guardError) {
        inFlightRef.current = false;
        setIsVerifyingPreSign(false);
        setPreSignError(guardError);
        return;
      }
      try {
        dispatch();
      } catch (err) {
        inFlightRef.current = false;
        setPreSignError(decodeTradeError(err));
      } finally {
        setIsVerifyingPreSign(false);
      }
    });
  }

  function submit(call: TradeCall, options?: { onSuccess?: () => void }) {
    dispatchWithPreSignCheck('single', () => {
      writeContract({ ...call, chainId: targetChainId } as never, options);
    });
  }

  function submitBatch(calls: readonly TradeCall[], options?: { onSuccess?: () => void }, capabilities?: TradeSendCallsCapabilities) {
    dispatchWithPreSignCheck('batch', () => {
      const mappedCalls = calls.map(({ address, abi, functionName, args, value }) => ({ to: address, abi, functionName, args, value }));
      sendCalls({ chainId: targetChainId, calls: mappedCalls, forceAtomic: true, ...(capabilities ? { capabilities } : {}) } as never, options);
    });
  }

  return { submit, submitBatch, status, txHash, errorMessage };
}
