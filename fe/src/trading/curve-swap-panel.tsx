'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { type Address, formatUnits, zeroAddress } from 'viem';
import { useAccount, useBalance, usePublicClient, useReadContract } from 'wagmi';
import { chainName, DEFAULT_CHAIN_ID } from '@/api/chains';
import { quoteLogoUri } from '@/api/quote-logo';
import { openWalletDialog } from '@/wallet/open-wallet-dialog';
import { curveTradeAbi } from './curveAbi';
import { erc20Abi } from './erc20Abi';
import { useCurveQuote } from './use-curve-quote';
import { useSyntheticCurveQuote } from './use-synthetic-curve-quote';
import { useTokenAllowance } from './use-token-allowance';
import { useTradeSettings } from './use-trade-settings';
import { useTradeSubmission } from './use-trade-submission';
import { useCanBatchCalls } from './use-can-batch-calls';
import { usePaymasterCapability } from './use-paymaster-capability';
import { PAYMASTER_SERVICE_URL } from './paymasterConfig';
import { useRefetchQuoteAfterApproval } from './use-refetch-quote-after-approval';
import { ApproveOrActionButton } from './approve-or-action-button';
import { TradeStatus } from './trade-status';
import { applySlippage } from './amount';
import { makeCurveReverseSolve } from './reverse-quote';
import { useSwapAmounts } from './use-swap-amounts';
import { SwapShell } from './swap-shell';
import { TradeCard } from './trade-card';
import { TokenSelector } from './token-selector';
import { usdPriceFor, usdText, type UsdPrices } from './trade-usd';
import { describePriceImpact, probeAmount, priceImpactBps, usePriceImpactAck } from './price-impact';
import { formatBalanceAmount, minReceivedText } from './trade-amount-format';
import { deriveQuoteState } from './trade-button-state';
import { useTokenFeeWarning } from './use-token-fee-warning';

export interface CurveSwapPanelProps {
  curveAddress: Address;
  tokenAddress: Address;
  // The launched token's own decimals — NOT the quote asset's.
  tokenDecimals: number;
  tokenSymbol?: string | null;
  tokenLogoUri?: string | null;
  quoteAsset: { address: Address; symbol: string | null; decimals: number };
  explorerBase: string | null;
  usdPrices?: UsdPrices;
  chainId?: number;
  targetChainName?: string;
}

interface PanelToken {
  address: Address;
  symbol: string | null;
  decimals: number;
  logoUri: string | null;
}

export function CurveSwapPanel({
  curveAddress, tokenAddress, tokenDecimals, tokenSymbol, tokenLogoUri, quoteAsset, explorerBase, usdPrices,
  chainId: targetChainIdProp, targetChainName,
}: CurveSwapPanelProps) {
  const targetChainId = targetChainIdProp ?? DEFAULT_CHAIN_ID;
  // 'buy' = quote asset -> launched token (curve.buy); 'sell' = launched token -> quote (curve.sell).
  const [direction, setDirection] = useState<'buy' | 'sell'>('buy');
  const { address: account, chainId, isConnected } = useAccount();
  const { settings, update } = useTradeSettings();
  const isNativeQuote = quoteAsset.address === zeroAddress;
  const isWrongChain = chainId !== targetChainId;

  const launched: PanelToken = { address: tokenAddress, symbol: tokenSymbol ?? null, decimals: tokenDecimals, logoUri: tokenLogoUri ?? null };
  const quoteTok: PanelToken = {
    address: quoteAsset.address,
    symbol: quoteAsset.symbol,
    decimals: quoteAsset.decimals,
    logoUri: quoteLogoUri(quoteAsset.address, null, targetChainId),
  };
  const tokenIn = direction === 'buy' ? quoteTok : launched;
  const tokenOut = direction === 'buy' ? launched : quoteTok;

  const client = usePublicClient({ chainId: targetChainId });
  // No dependence on the connected account: the reverse quote simulates as a synthetic account.
  const solve = useMemo(
    () => (client
      ? makeCurveReverseSolve(client, { curveAddress, direction, tokenAddress, quoteAssetAddress: quoteAsset.address, isNativeQuote, chainId: targetChainId })
      : null),
    [client, curveAddress, direction, tokenAddress, quoteAsset.address, isNativeQuote, targetChainId],
  );
  const amounts = useSwapAmounts({
    tokenInDecimals: tokenIn.decimals,
    tokenOutDecimals: tokenOut.decimals,
    solve,
    solveKey: `${targetChainId}:curve:${curveAddress}:${direction}`,
  });
  const amountIn = amounts.amountIn;

  // Balance of whatever is being sold: native coin when buying with a native quote, otherwise an
  // ERC20 balanceOf on the quote asset (buy) or the launched token (sell).
  const sellsNative = direction === 'buy' && isNativeQuote;
  const nativeBalance = useBalance({
    address: account,
    chainId: targetChainId,
    query: { enabled: sellsNative && Boolean(account) },
  });
  const tokenInBalanceQuery = useReadContract({
    address: tokenIn.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: account ? [account] : undefined,
    chainId: targetChainId,
    query: { enabled: !sellsNative && Boolean(account) },
  });
  const tokenInBalance = tokenInBalanceQuery.data;
  const allowance = useTokenAllowance(sellsNative ? undefined : tokenIn.address, sellsNative ? undefined : curveAddress, targetChainId);

  const sellBalance = isConnected ? (sellsNative ? nativeBalance.data?.value : tokenInBalance) : undefined;
  const hasInsufficientBalance = sellBalance !== undefined && sellBalance < amountIn;
  // Don't prompt the user to approve an amount they're already known not to hold.
  const needsApproval = !sellsNative && amountIn > 0n && !hasInsufficientBalance && allowance.allowance < amountIn;

  // Never mask a terminal curve revert (CurveGraduated / UnexpectedNativeValue) behind the synthetic fallback.
  const isTerminalCurveRevert = (message: string | null): boolean => Boolean(
    message && (/already graduated|does not accept native eth|CurveGraduated|UnexpectedNativeValue/i.test(message)),
  );
  const useWalletQuote = Boolean(account && !isWrongChain);
  const walletQuote = useCurveQuote({
    curveAddress: useWalletQuote ? curveAddress : undefined,
    direction,
    amountIn,
    recipient: account,
    nativeValue: sellsNative ? amountIn : undefined,
    chainId: targetChainId,
  });
  // When disconnected / wrong chain, OR when the connected wallet's own simulation reverts because
  // it does not yet hold enough balance or allowance (not a terminal curve revert like CurveGraduated),
  // fall back to the synthetic funded + approved simulation so the user still sees a live quote.
  const walletQuoteBlockedByBalanceOrAllowance =
    useWalletQuote
    && (hasInsufficientBalance || needsApproval)
    && walletQuote.outputAmount === null
    && walletQuote.errorMessage !== null
    && !isTerminalCurveRevert(walletQuote.errorMessage);
  const useSyntheticMain = !useWalletQuote || walletQuoteBlockedByBalanceOrAllowance;
  const syntheticQuote = useSyntheticCurveQuote({
    curveAddress, direction, amountIn, tokenAddress, quoteAssetAddress: quoteAsset.address, isNativeQuote, enabled: useSyntheticMain, chainId: targetChainId,
  });
  const quote = useSyntheticMain ? syntheticQuote : walletQuote;
  // The curve holds the token reserve, so the transfer probe uses the amounts for this quote.
  const tokenWarning = useTokenFeeWarning([
    { ...launched, amount: tokenIn.address === launched.address ? amountIn : quote.outputAmount },
    { ...quoteTok, amount: tokenIn.address === quoteTok.address ? amountIn : quote.outputAmount },
  ], curveAddress, targetChainId);
  const probeIn = probeAmount(amountIn);
  const walletProbeQuote = useCurveQuote({
    curveAddress: useWalletQuote && !useSyntheticMain ? curveAddress : undefined,
    direction,
    amountIn: probeIn ?? 0n,
    recipient: account,
    nativeValue: sellsNative && probeIn !== null ? probeIn : undefined,
    chainId: targetChainId,
  });
  // Always keep probe and main quote on the same sender so snipe-tax / address-specific rates match.
  const syntheticProbeQuote = useSyntheticCurveQuote({
    curveAddress, direction, amountIn: probeIn ?? 0n, tokenAddress, quoteAssetAddress: quoteAsset.address, isNativeQuote, enabled: useSyntheticMain, chainId: targetChainId,
  });
  const probeQuote = useSyntheticMain ? syntheticProbeQuote : walletProbeQuote;
  // Price impact = how much worse this trade's rate is than a small (1%) probe quote's rate, which sits on the marginal price.
  const impact = describePriceImpact(priceImpactBps({ amountIn, output: quote.outputAmount, probeIn, probeOut: probeQuote.outputAmount }), 'curve');
  const impactAck = usePriceImpactAck(amountIn, impact.level);
  const submission = useTradeSubmission(targetChainId);
  const canBatch = useCanBatchCalls(settings.oneClickTradeOptIn, targetChainId);
  const paymasterCapable = usePaymasterCapability(targetChainId);
  const isSubmitting = submission.status === 'pending' || submission.status === 'confirming';

  useRefetchQuoteAfterApproval(allowance.isConfirmingApproval, walletQuote.refetch);

  // A batched approve+trade confirms the ERC20->curve allowance without ever going through
  // allowance's own approve(), and every confirmed trade updates the user's on-chain sell balance.
  const wasConfirmed = useRef(false);
  useEffect(() => {
    if (!wasConfirmed.current && submission.status === 'confirmed') {
      allowance.refetch();
      void nativeBalance.refetch?.();
      void tokenInBalanceQuery.refetch?.();
    }
    wasConfirmed.current = submission.status === 'confirmed';
  }, [submission.status, allowance, nativeBalance, tokenInBalanceQuery]);

  function submitTrade() {
    if (isWrongChain || amountIn === 0n || !account || quote.outputAmount === null || quote.outputAmount <= 0n) return;
    // minTokensOut when buying, minQuoteOut when selling.
    const minOut = applySlippage(quote.outputAmount, settings.slippageBps, 'curve');
    const tradeCall = direction === 'buy'
      ? { address: curveAddress, abi: curveTradeAbi, functionName: 'buy', args: [amountIn, minOut, account], value: isNativeQuote ? amountIn : undefined }
      : { address: curveAddress, abi: curveTradeAbi, functionName: 'sell', args: [amountIn, minOut, account] };
    if (needsApproval && canBatch) {
      // Exact amountIn, never maxUint256 — matches useTokenAllowance's own approve() convention
      // for this plain ERC20->curve approval (unlike Permit2's always-maxUint256 approval).
      const approveCall = { address: tokenIn.address, abi: erc20Abi, functionName: 'approve', args: [curveAddress, amountIn] };
      // Unset in every real environment today (paymasterConfig.ts) — see use-paymaster-capability.ts.
      const capabilities = PAYMASTER_SERVICE_URL && paymasterCapable ? { paymasterService: { url: PAYMASTER_SERVICE_URL } } : undefined;
      submission.submitBatch([approveCall, tradeCall], { onSuccess: () => amounts.reset() }, capabilities);
    } else {
      submission.submit(tradeCall, { onSuccess: () => amounts.reset() });
    }
  }

  const quoteState = deriveQuoteState({
    source: amounts.source, reverseStatus: amounts.reverseStatus, amountIn, outputAmount: quote.outputAmount, errorMessage: quote.errorMessage,
    isLoading: useSyntheticMain ? syntheticQuote.isLoading : undefined,
  });
  const blockApproveOnQuoteUnavailable = Boolean(
    isTerminalCurveRevert(quote.errorMessage)
    || (useSyntheticMain && syntheticQuote.errorMessage !== null)
    || quote.outputAmount === 0n,
  );
  const buyText = amounts.source === 'buy'
    ? amounts.buyTypedText
    : (quote.outputAmount !== null ? formatUnits(quote.outputAmount, tokenOut.decimals) : '');
  const reverseUnavailable = amounts.source === 'buy' && amounts.reverseStatus === 'unavailable';
  const sellHint = reverseUnavailable ? 'Quote unavailable'
    : amounts.source === 'buy' && amounts.reverseStatus === 'loading' ? 'Estimating…' : null;
  const buyHint = amounts.source === 'sell' && amountIn > 0n && quote.outputAmount === null && quote.errorMessage
    ? `Quote unavailable: ${quote.errorMessage}` : null;
  const priceFor = (token: PanelToken) => usdPriceFor(usdPrices, token.address);
  const fixedSelector = (token: PanelToken, menuPlacement: 'above' | 'below' = 'below') => {
    const option = { key: token.address, symbol: token.symbol ?? '—', logoUri: token.logoUri };
    return <TokenSelector options={[option]} selected={option} onSelect={() => {}} chainId={targetChainId} menuPlacement={menuPlacement} />;
  };

  return (
    <SwapShell venueLabel="Bonding curve" venueKind="curve" settings={settings} onSettingsChange={update}>
      <TradeCard
        sell={{
          value: amounts.sellText, onChange: amounts.onSellChange, ariaLabel: 'Sell amount',
          selector: fixedSelector(tokenIn, 'above'),
          usdText: usdText(amountIn, tokenIn.decimals, priceFor(tokenIn)), hint: sellHint,
          balanceText: sellBalance === undefined ? null : `Balance: ${formatBalanceAmount(sellBalance, tokenIn.decimals)} ${tokenIn.symbol ?? 'token'}`,
          insufficientBalance: hasInsufficientBalance,
        }}
        buy={{
          value: buyText, onChange: amounts.onBuyChange, ariaLabel: 'Buy amount',
          selector: fixedSelector(tokenOut),
          usdText: usdText(quote.outputAmount, tokenOut.decimals, priceFor(tokenOut)), hint: buyHint,
        }}
        onFlip={() => { setDirection(direction === 'buy' ? 'sell' : 'buy'); amounts.flip(); }}
        tokenWarning={tokenWarning}
        priceImpact={impact.text === null ? null : { text: impact.text, level: impact.level, acknowledged: impactAck.acknowledged, onAcknowledge: impactAck.set }}
        minReceived={minReceivedText(quote.outputAmount, settings.slippageBps, 'curve', tokenOut.decimals, tokenOut.symbol)}
        footer={<>
          <ApproveOrActionButton
            needsApproval={needsApproval}
            amountIn={amountIn}
            isWrongChain={isWrongChain}
            hasInsufficientBalance={hasInsufficientBalance}
            tokenInSymbol={tokenIn.symbol ?? undefined}
            canBatchApprove={canBatch}
            quoteState={quoteState}
            isConnected={isConnected}
            balanceKnown={sellBalance !== undefined}
            onConnect={openWalletDialog}
            isSubmitting={isSubmitting}
            allowance={allowance}
            actionBlocked={impactAck.blocked}
            blockApproveOnQuoteUnavailable={blockApproveOnQuoteUnavailable}
            actionLabel="Swap"
            onAction={submitTrade}
            targetChainId={targetChainId}
            targetChainName={targetChainName ?? chainName(targetChainId)}
          />
          <TradeStatus status={submission.status} txHash={submission.txHash} errorMessage={submission.errorMessage} explorerBase={explorerBase} />
        </>}
      />
    </SwapShell>
  );
}
