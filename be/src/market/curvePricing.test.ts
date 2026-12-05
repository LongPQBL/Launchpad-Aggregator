import { describe, expect, it } from 'vitest';
import { v2FactoryStateAbi } from '../launchpads/pons/v2/abi.js';
import { isHistoricalStateUnavailable, priceActiveCurveFromLatestReserves } from './curvePricing.js';

describe('isHistoricalStateUnavailable', () => {
  it('detects pruned historical state errors including nested causes', () => {
    expect(isHistoricalStateUnavailable(new Error('historical state 6e1a1747 is not available'))).toBe(true);
    expect(isHistoricalStateUnavailable({ cause: { details: 'missing trie node 0xabc' } })).toBe(true);
    expect(isHistoricalStateUnavailable(new Error('execution reverted'))).toBe(false);
  });
});

describe('priceActiveCurveFromLatestReserves', () => {
  // Real live SPHX curve trades captured from Robinhood Chain mainnet (blocks 130640220..130640240)
  const virtualQuote = 1_680_000_000_000_000_000n;
  const trades = [
    {
      txHash: '0x01', logIndex: 25, blockNumber: 130_640_220n, sourceEvent: 'CurveBuy', side: 'buy',
      quoteAmountRaw: 34_985_422_740_524_783n, tokenAmountRaw: 20_000_000_000_000_001_878_333_333n,
    },
    {
      txHash: '0x02', logIndex: 4, blockNumber: 130_640_238n, sourceEvent: 'CurveBuy', side: 'buy',
      quoteAmountRaw: 1_000_000_000_000n, tokenAmountRaw: 559_146_847_640_773_186_016n,
    },
  ];
  const feeTax = new Map([
    ['0x01:25', { feeRaw: 349_854_227_405_247n, taxRaw: 349_854_227_405_247n }],
    ['0x02:4', { feeRaw: 11_900_000_000n, taxRaw: 10_000_000_000n }],
  ]);
  const finalRealQuote = (trades[0]!.quoteAmountRaw - 349_854_227_405_247n - 349_854_227_405_247n)
    + (trades[1]!.quoteAmountRaw - 11_900_000_000n - 10_000_000_000n);
  const finalQuote = virtualQuote + finalRealQuote;
  const finalToken = 1_000_000_000_000_000_000_000_000_000n - trades[0]!.tokenAmountRaw - trades[1]!.tokenAmountRaw;

  const mockClient = {
    getBlockNumber: async () => 130_640_300n,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'quoteReserve') return finalQuote;
      if (functionName === 'tokenReserve') return finalToken;
      if (functionName === 'realQuoteReserve') return finalRealQuote;
      throw new Error(`unexpected ${functionName}`);
    },
  };

  it('prices every curve trade to 0-wei accuracy without needing archive state', async () => {
    const result = await priceActiveCurveFromLatestReserves(
      mockClient,
      { curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e', tokenDecimals: 18, quoteAssetDecimals: 18 },
      trades,
      feeTax,
    );
    expect(result.reserves).toEqual({ quote: finalQuote, token: finalToken });
    expect(result.updates).toHaveLength(2);
    // Trade 0 post-trade reserves equal virtualQuote + net0 / (1e27 - tokens0)
    const after0Quote = virtualQuote + (trades[0]!.quoteAmountRaw - 349_854_227_405_247n - 349_854_227_405_247n);
    const after0Token = 1_000_000_000_000_000_000_000_000_000n - trades[0]!.tokenAmountRaw;
    expect(result.updates[0]!.priceNumeratorRaw).toBe((after0Quote * 10n ** 18n).toString());
    expect(result.updates[0]!.priceDenominatorRaw).toBe((after0Token * 10n ** 18n).toString());
    expect(result.updates[1]!.priceNumeratorRaw).toBe((finalQuote * 10n ** 18n).toString());
    expect(result.updates[1]!.priceDenominatorRaw).toBe((finalToken * 10n ** 18n).toString());
  });

  it('fails closed when any trade is missing (0-wei virtualQuote invariant check)', async () => {
    await expect(priceActiveCurveFromLatestReserves(
      mockClient,
      { curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e', tokenDecimals: 18, quoteAssetDecimals: 18 },
      [trades[1]!], // missing trade 0!
      feeTax,
    )).rejects.toThrow(/differs from virtual quote/);
  });

  it('rejects intermediate negative realQuoteReserve even if net quote delta returns to virtualQuote', async () => {
    // Counterexample: Sell1 (+500 quote -> rewind) then Buy2 (-500 quote -> drops below virtualQuote=1000)
    const badClient = {
      getBlockNumber: async () => 200n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'quoteReserve') return 1000n;
        if (functionName === 'tokenReserve') return 1002n;
        if (functionName === 'realQuoteReserve') return 0n;
        throw new Error(`unexpected ${functionName}`);
      },
    };
    const badTrades = [
      { txHash: '0xa1', logIndex: 0, blockNumber: 100n, sourceEvent: 'CurveSell', side: 'sell', quoteAmountRaw: 500n, tokenAmountRaw: 334n },
      { txHash: '0xa2', logIndex: 0, blockNumber: 101n, sourceEvent: 'CurveBuy', side: 'buy', quoteAmountRaw: 500n, tokenAmountRaw: 333n },
    ];
    const zeroFees = new Map([['0xa1:0', { feeRaw: 0n, taxRaw: 0n }], ['0xa2:0', { feeRaw: 0n, taxRaw: 0n }]]);
    await expect(priceActiveCurveFromLatestReserves(
      badClient,
      { curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e', tokenDecimals: 18, quoteAssetDecimals: 18 },
      badTrades,
      zeroFees,
    )).rejects.toThrow(/dropped below virtual quote/);
  });

  it('fails closed when on-chain factory reports curve phase is no longer active', async () => {
    let seenPhaseAbi: unknown;
    const sweptClient = {
      getBlockNumber: async () => 130_640_300n,
      readContract: async ({ abi, functionName }: { abi?: unknown; functionName: string }) => {
        if (functionName === 'quoteReserve') return finalQuote;
        if (functionName === 'tokenReserve') return finalToken;
        if (functionName === 'realQuoteReserve') return finalRealQuote;
        if (functionName === 'getLaunchedToken') { seenPhaseAbi = abi; return { phase: 1, exists: true }; }
        throw new Error(`unexpected ${functionName}`);
      },
    };
    await expect(priceActiveCurveFromLatestReserves(
      sweptClient,
      {
        curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e',
        factoryAddress: '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e',
        tokenAddress: '0x0000000000000000000000000000000000000001',
        tokenDecimals: 18, quoteAssetDecimals: 18,
      },
      trades,
      feeTax,
    )).rejects.toThrow(/phase 1.*no longer active/);
    expect(seenPhaseAbi).toBe(v2FactoryStateAbi);
  });

  it('prices pre-window active curves with exact 0-wei per-step AMM equation verification and rejects shifted reserves', async () => {
    // Only trade 1 is inside the history window (trade 0 occurred before ENVIO_HISTORY_START_BLOCK).
    const preWindowResult = await priceActiveCurveFromLatestReserves(
      mockClient,
      { curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e', tokenDecimals: 18, quoteAssetDecimals: 18 },
      [trades[1]!],
      feeTax,
      undefined,
      { preWindow: true },
    );
    expect(preWindowResult.anchorBlock).toBe(trades[1]!.blockNumber);
    expect(preWindowResult.updates).toHaveLength(1);
    expect(preWindowResult.updates[0]!.priceNumeratorRaw).toBe((finalQuote * 10n ** 18n).toString());
    expect(preWindowResult.updates[0]!.priceDenominatorRaw).toBe((finalToken * 10n ** 18n).toString());

    // Simulate an unindexed trailing buy that shifted reserves after trade 1: must fail closed!
    const shiftedClient = {
      getBlockNumber: async () => 130_640_300n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'quoteReserve') return finalQuote + 10_000_000_000_000_000n;
        if (functionName === 'tokenReserve') return finalToken - 5_000_000_000_000_000_000_000_000n;
        if (functionName === 'realQuoteReserve') return finalRealQuote + 10_000_000_000_000_000n;
        throw new Error(`unexpected ${functionName}`);
      },
    };
    await expect(priceActiveCurveFromLatestReserves(
      shiftedClient,
      { curveAddress: '0x8c2a69b08d30a05ff4dfd4ee1796cb681b26ae8e', tokenDecimals: 18, quoteAssetDecimals: 18 },
      [trades[1]!],
      feeTax,
      undefined,
      { preWindow: true },
    )).rejects.toThrow(/invariant k increased|equation mismatch/);
  });
});
