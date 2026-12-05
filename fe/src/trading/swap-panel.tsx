'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { type Address, type Hex, formatUnits, maxUint256, zeroAddress } from 'viem';
import { useAccount, useBalance, usePublicClient, useReadContract } from 'wagmi';
import { chainName, chainNativeSymbol, DEFAULT_CHAIN_ID } from '@/api/chains';
import { quoteLogoUri } from '@/api/quote-logo';
import { getChainTradingContracts } from './chain-contracts';
import { erc20Abi } from './erc20Abi';
import { universalRouterAbi } from './universalRouterAbi';
import { usePoolFee } from './use-pool-fee';
import { useV3SwapQuote } from './use-v3-swap-quote';
import { useV2SwapQuote } from './use-v2-swap-quote';
import { encodeV2SwapInput } from './v2SwapEncoding';
import { usePermit2Permit } from './use-permit2-permit';
import { useTokenAllowance } from './use-token-allowance';
import { useTradeSettings } from './use-trade-settings';
import { useTradeSubmission } from './use-trade-submission';
import { ApproveOrActionButton } from './approve-or-action-button';
import { openWalletDialog } from '@/wallet/open-wallet-dialog';
import { TradeStatus } from './trade-status';
import { TokenSelector, type TokenSelectorOption } from './token-selector';
import { useCanBatchCalls } from './use-can-batch-calls';
import { usePaymasterCapability } from './use-paymaster-capability';
import { PAYMASTER_SERVICE_URL } from './paymasterConfig';
import { applySlippage } from './amount';
import { makeV2ReverseSolve, makeV3ReverseSolve } from './reverse-quote';
import { useSwapAmounts } from './use-swap-amounts';
import { TradeCard } from './trade-card';
import { SwapShell } from './swap-shell';
import { usdText, usdPriceFor, type UsdPrices } from './trade-usd';
import { useTokenFeeWarning } from './use-token-fee-warning';
import { describePriceImpact, probeAmount, priceImpactBps, usePriceImpactAck } from './price-impact';
import { formatBalanceAmount, minReceivedText } from './trade-amount-format';
import { deriveQuoteState } from './trade-button-state';
import { encodePermit2PermitInput } from './v4SwapEncoding';
import {
  MSG_SENDER, ADDRESS_THIS,
  encodeV3SwapInput, encodeWrapEthInput, encodeUnwrapWethInput, encodeExecuteCommands,
} from './v3SwapEncoding';

export interface SwapToken {
  address: Address;
  symbol: string | null;
  decimals: number;
  // null when no logo is known for this address — the token-selector falls back to a letter
  // avatar (TokenImage's existing behavior), never a guessed or fabricated URL.
  logoUri: string | null;
}

export interface SwapPanelProps {
  poolAddress: Address;
  // 'v2' routes through a Uniswap V2 pair (quoted from its reserves); the default is a V3 pool.
  venue?: 'v3' | 'v2';
  tokenA: SwapToken;
  tokenB: SwapToken;
  explorerBase: string | null;
  usdPrices?: UsdPrices;
  chainId?: number;
  targetChainName?: string;
}

function computeDeadline(minutes: number): bigint {
  return BigInt(Math.floor(Date.now() / 1000 + minutes * 60));
}

export function SwapPanel({ poolAddress, venue = 'v3', tokenA, tokenB, explorerBase, usdPrices, chainId: targetChainIdProp, targetChainName }: SwapPanelProps) {
  const targetChainId = targetChainIdProp ?? DEFAULT_CHAIN_ID;
  const contracts = getChainTradingContracts(targetChainId);
  const nativeSymbol = chainNativeSymbol(targetChainId);
  const wrappedSymbol = `W${nativeSymbol}`;
  const isWrappedNative = (token: SwapToken): boolean =>
    Boolean(contracts && token.address.toLowerCase() === contracts.wrappedNative.toLowerCase());
  const isV2 = venue === 'v2';
  const [direction, setDirection] = useState<'aToB' | 'bToA'>('aToB');
  // Governs the native/wrapped choice on whichever side currently holds the wrapped-native leg (if any) — a
  // single boolean, not per-direction, since flipping direction only changes whether that leg
  // is currently "in" or "out", never which side it's on. Irrelevant when neither tokenA nor
  // tokenB is the chain's wrapped native asset.
  const [useNativeEth, setUseNativeEth] = useState(true);
  const { address: account, chainId, isConnected } = useAccount();
  const { settings, update } = useTradeSettings();
  const isWrongChain = chainId !== targetChainId;
  const { fee } = usePoolFee(isV2 ? undefined : poolAddress, targetChainId);

  const tokenIn = direction === 'aToB' ? tokenA : tokenB;
  const tokenOut = direction === 'aToB' ? tokenB : tokenA;
  const client = usePublicClient({ chainId: targetChainId });
  const solve = useMemo(
    () => (client && isV2 ? makeV2ReverseSolve(client, { pair: poolAddress, tokenIn: tokenIn.address })
      : client && fee !== null ? makeV3ReverseSolve(client, { tokenIn: tokenIn.address, tokenOut: tokenOut.address, fee, chainId: targetChainId })
        : null),
    [client, isV2, poolAddress, fee, tokenIn.address, tokenOut.address, targetChainId],
  );
  const amounts = useSwapAmounts({
    tokenInDecimals: tokenIn.decimals,
    tokenOutDecimals: tokenOut.decimals,
    solve,
    solveKey: `${targetChainId}:${venue}:${poolAddress}:${tokenIn.address}:${tokenOut.address}:${fee}`,
  });
  const amountIn = amounts.amountIn;

  const nativeIn = useNativeEth && isWrappedNative(tokenIn);
  const nativeOut = useNativeEth && isWrappedNative(tokenOut);

  const tokenInBalanceQuery = useReadContract({
    address: tokenIn.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: account ? [account] : undefined,
    chainId: targetChainId,
    query: { enabled: Boolean(account) && !nativeIn },
  });
  const tokenInBalance = tokenInBalanceQuery.data;
  const nativeBalance = useBalance({
    address: account,
    chainId: targetChainId,
    query: { enabled: nativeIn && Boolean(account) },
  });
  const erc20Allowance = useTokenAllowance(nativeIn ? undefined : tokenIn.address, contracts?.permit2, targetChainId);
  const permit2 = usePermit2Permit(nativeIn ? undefined : tokenIn.address, contracts?.universalRouter, amountIn, targetChainId);
  const v3Quote = useV3SwapQuote({ tokenIn: tokenIn.address, tokenOut: tokenOut.address, fee: isV2 ? null : fee, amountIn, chainId: targetChainId });
  const v2Quote = useV2SwapQuote({ pair: isV2 ? poolAddress : undefined, tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn, chainId: targetChainId });
  const quote = isV2 ? v2Quote : v3Quote;
  const probeIn = probeAmount(amountIn);
  const v3ProbeQuote = useV3SwapQuote({ tokenIn: tokenIn.address, tokenOut: tokenOut.address, fee: isV2 ? null : fee, amountIn: probeIn ?? 0n, chainId: targetChainId });
  const v2ProbeQuote = useV2SwapQuote({ pair: isV2 ? poolAddress : undefined, tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: probeIn ?? 0n, chainId: targetChainId });
  const probeQuote = isV2 ? v2ProbeQuote : v3ProbeQuote;
  // Price impact = how much worse this trade's rate is than a small (1%) probe quote's rate, which sits on the marginal price.
  const impact = describePriceImpact(priceImpactBps({ amountIn, output: quote.outputAmount, probeIn, probeOut: probeQuote.outputAmount }), 'pool');
  const impactAck = usePriceImpactAck(amountIn, impact.level);
  const tokenWarning = useTokenFeeWarning([
    { ...tokenA, amount: tokenIn.address === tokenA.address ? amountIn : quote.outputAmount },
    { ...tokenB, amount: tokenIn.address === tokenB.address ? amountIn : quote.outputAmount },
  ], poolAddress, targetChainId);
  const submission = useTradeSubmission(targetChainId);
  const canBatch = useCanBatchCalls(settings.oneClickTradeOptIn, targetChainId);
  const paymasterCapable = usePaymasterCapability(targetChainId);
  const isSubmitting = submission.status === 'pending' || submission.status === 'confirming';

  // A batched approve+swap confirms the ERC20->Permit2 approval without ever going through
  // erc20Allowance's own approve() (which is what its internal refetch-after-receipt is watching
  // for) — without this, the cached pre-batch allowance (0) stays stale, so a later swap of the
  // same token would wrongly believe approval is still needed and re-batch a redundant approve.
  // The ref-guarded edge trigger (not just "status === 'confirmed'") matches
  // use-refetch-quote-after-approval.ts's existing pattern: erc20Allowance.refetch is a fresh
  // closure every render, so depending on it directly would call refetch() on every re-render
  // while status stays 'confirmed', not just once per confirmation.
  const wasConfirmed = useRef(false);
  useEffect(() => {
    if (!wasConfirmed.current && submission.status === 'confirmed') {
      erc20Allowance.refetch();
      void nativeBalance.refetch?.();
      void tokenInBalanceQuery.refetch?.();
    }
    wasConfirmed.current = submission.status === 'confirmed';
  }, [submission.status, erc20Allowance, nativeBalance, tokenInBalanceQuery]);

  const sellBalance = isConnected ? (nativeIn ? nativeBalance.data?.value : tokenInBalance) : undefined;
  const hasInsufficientBalance = sellBalance !== undefined && sellBalance < amountIn;
  const needsErc20Approval = !nativeIn && amountIn > 0n && !hasInsufficientBalance && erc20Allowance.allowance < amountIn;

  function displaySymbol(token: SwapToken, isCurrentlyNative: boolean): string {
    if (isWrappedNative(token) && isCurrentlyNative) return nativeSymbol;
    return token.symbol ?? 'token';
  }

  async function submitSwap() {
    // Clear any stale signature-rejection error from a previous attempt as soon as a new submit
    // begins, regardless of outcome — same reasoning as v4-swap-panel.tsx's identical guard.
    permit2.resetSignError();
    if (isWrongChain || !contracts || amountIn === 0n || !account || quote.outputAmount === null || (!isV2 && fee === null)) return;
    const amountOutMinimum = applySlippage(quote.outputAmount, settings.slippageBps, 'pool');

    let permitInput: Hex | null = null;
    if (!nativeIn && permit2.needsPermit) {
      // signPermit() calls signTypedDataAsync, which throws when the user rejects the wallet's
      // signature request. submitSwap is invoked as `void submitSwap()` from the UI, so an
      // uncaught throw here would become an unhandled promise rejection.
      let signed;
      try {
        signed = await permit2.signPermit();
      } catch {
        return;
      }
      if (!signed) return;
      permitInput = encodePermit2PermitInput(signed.permitSingle, signed.signature);
    }

    const swapInput = isV2
      ? encodeV2SwapInput({
        tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn, amountOutMinimum,
        payerIsUser: !nativeIn, recipient: nativeOut ? ADDRESS_THIS : MSG_SENDER,
      })
      : encodeV3SwapInput({
        tokenIn: tokenIn.address,
        tokenOut: tokenOut.address,
        fee: fee as number,
        amountIn,
        amountOutMinimum,
        payerIsUser: !nativeIn,
        recipient: nativeOut ? ADDRESS_THIS : MSG_SENDER,
      });
    const wrapInput = nativeIn ? encodeWrapEthInput({ recipient: ADDRESS_THIS, amountMinimum: amountIn }) : null;
    const unwrapInput = nativeOut ? encodeUnwrapWethInput({ recipient: MSG_SENDER, amountMinimum: amountOutMinimum }) : null;

    const commands = encodeExecuteCommands({ needsPermit: permitInput !== null, nativeIn, nativeOut, swap: isV2 ? 'v2' : 'v3' });
    const inputs = [
      ...(permitInput ? [permitInput] : []),
      ...(wrapInput ? [wrapInput] : []),
      swapInput,
      ...(unwrapInput ? [unwrapInput] : []),
    ];
    // Floor the whole computed deadline, not just the current-timestamp half — a fractional
    // settings.deadlineMinutes otherwise makes the sum non-integer, and BigInt() throws a
    // RangeError on a non-integer number (same fix already applied in the V4 panel).
    const deadline = computeDeadline(settings.deadlineMinutes);

    const executeCall = {
      address: contracts.universalRouter, abi: universalRouterAbi, functionName: 'execute',
      args: [commands, inputs, deadline],
      value: nativeIn ? amountIn : undefined,
    };

    if (needsErc20Approval && canBatch) {
      const approveCall = { address: tokenIn.address, abi: erc20Abi, functionName: 'approve', args: [contracts.permit2, maxUint256] };
      // Unset in every real environment today (paymasterConfig.ts) — see use-paymaster-capability.ts.
      const capabilities = PAYMASTER_SERVICE_URL && paymasterCapable ? { paymasterService: { url: PAYMASTER_SERVICE_URL } } : undefined;
      submission.submitBatch([approveCall, executeCall], { onSuccess: () => amounts.reset() }, capabilities);
    } else {
      submission.submit(executeCall, { onSuccess: () => amounts.reset() });
    }
  }

  function sideOptions(token: SwapToken): readonly TokenSelectorOption[] {
    const resolvedLogo = quoteLogoUri(token.address, token.logoUri, targetChainId);
    if (!isWrappedNative(token)) return [{ key: token.address, symbol: token.symbol ?? '—', logoUri: resolvedLogo }];
    return [
      { key: 'eth', symbol: nativeSymbol, logoUri: quoteLogoUri(zeroAddress, null, targetChainId) },
      { key: 'weth', symbol: token.symbol ?? wrappedSymbol, logoUri: resolvedLogo },
    ];
  }

  function selectedOption(token: SwapToken): TokenSelectorOption {
    const resolvedLogo = quoteLogoUri(token.address, token.logoUri, targetChainId);
    if (!isWrappedNative(token)) return { key: token.address, symbol: token.symbol ?? '—', logoUri: resolvedLogo };
    return useNativeEth
      ? { key: 'eth', symbol: nativeSymbol, logoUri: quoteLogoUri(zeroAddress, null, targetChainId) }
      : { key: 'weth', symbol: token.symbol ?? wrappedSymbol, logoUri: resolvedLogo };
  }

  function handleSelect(token: SwapToken, key: string) {
    // Selecting the pool's single fixed (non-wrapped-native) token is a no-op — there is nothing else it
    // could become. Only a wrapped-native-leg side's 'eth'/'weth' choice actually changes state, and it's
    // the one shared useNativeEth boolean regardless of which side (in or out) it's on.
    if (isWrappedNative(token)) setUseNativeEth(key === 'eth');
  }

  const buyText = amounts.source === 'buy'
    ? amounts.buyTypedText
    : (quote.outputAmount !== null ? formatUnits(quote.outputAmount, tokenOut.decimals) : '');
  const reverseUnavailable = amounts.source === 'buy' && amounts.reverseStatus === 'unavailable';
  const sellHint = reverseUnavailable ? 'Quote unavailable'
    : amounts.source === 'buy' && amounts.reverseStatus === 'loading' ? 'Estimating…' : null;
  const buyHint = amounts.source === 'sell' && amountIn > 0n && quote.outputAmount === null && quote.errorMessage
    ? `Quote unavailable: ${quote.errorMessage}` : null;
  const priceFor = (token: SwapToken) => usdPriceFor(usdPrices, token.address);
  const quoteState = deriveQuoteState({ source: amounts.source, reverseStatus: amounts.reverseStatus, amountIn, outputAmount: quote.outputAmount, errorMessage: quote.errorMessage });

  return (
    <SwapShell venueLabel={isV2 ? 'Uniswap V2 pool' : 'Uniswap V3 pool'} venueKind="pool" settings={settings} onSettingsChange={update}>
      <TradeCard
        sell={{
          value: amounts.sellText, onChange: amounts.onSellChange, ariaLabel: 'Sell amount',
          selector: (<TokenSelector options={sideOptions(tokenIn)} selected={selectedOption(tokenIn)} onSelect={(key) => handleSelect(tokenIn, key)} chainId={targetChainId} menuPlacement="above" />),
          usdText: usdText(amountIn, tokenIn.decimals, priceFor(tokenIn)), hint: sellHint,
          balanceText: sellBalance === undefined ? null : `Balance: ${formatBalanceAmount(sellBalance, tokenIn.decimals)} ${displaySymbol(tokenIn, nativeIn)}`,
          insufficientBalance: hasInsufficientBalance,
        }}
        buy={{
          value: buyText, onChange: amounts.onBuyChange, ariaLabel: 'Buy amount',
          selector: (<TokenSelector options={sideOptions(tokenOut)} selected={selectedOption(tokenOut)} onSelect={(key) => handleSelect(tokenOut, key)} chainId={targetChainId} />),
          usdText: usdText(quote.outputAmount, tokenOut.decimals, priceFor(tokenOut)), hint: buyHint,
        }}
        onFlip={() => { setDirection(direction === 'aToB' ? 'bToA' : 'aToB'); amounts.flip(); }}
        tokenWarning={tokenWarning}
        priceImpact={impact.text === null ? null : { text: impact.text, level: impact.level, acknowledged: impactAck.acknowledged, onAcknowledge: impactAck.set }}
        minReceived={minReceivedText(quote.outputAmount, settings.slippageBps, 'pool', tokenOut.decimals, displaySymbol(tokenOut, nativeOut))}
        footer={<>
          {permit2.signError && (
            <p role="alert" className="text-sm text-destructive">
              {permit2.signError}
            </p>
          )}
          <ApproveOrActionButton
            needsApproval={needsErc20Approval}
            amountIn={amountIn}
            approveAmount={maxUint256}
            isWrongChain={isWrongChain}
            hasInsufficientBalance={hasInsufficientBalance}
            tokenInSymbol={displaySymbol(tokenIn, nativeIn)}
            canBatchApprove={canBatch}
            quoteState={amountIn > 0n && erc20Allowance.isAllowanceLoading ? 'loading' : quoteState}
            isConnected={isConnected}
            balanceKnown={sellBalance !== undefined}
            onConnect={openWalletDialog}
            isSubmitting={isSubmitting || permit2.isSigning}
            allowance={erc20Allowance}
            actionBlocked={impactAck.blocked}
            actionLabel="Swap"
            onAction={() => { void submitSwap(); }}
            targetChainId={targetChainId}
            targetChainName={targetChainName ?? chainName(targetChainId)}
          />
          <TradeStatus status={submission.status} txHash={submission.txHash} errorMessage={submission.errorMessage} explorerBase={explorerBase} />
        </>}
      />
    </SwapShell>
  );
}
