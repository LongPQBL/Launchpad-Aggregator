import { indexer } from "envio";

// This no-seed 10M-block experiment indexes Pons launches created inside the fixed window and
// writes only trades belonging to those launches. Dynamic child contracts are registered from
// each in-window Pons launch event.
const HANDOFF_BLOCK = 121560000n;
const isAtOrAfterHandoff = (blockNumber: bigint | number) => BigInt(blockNumber) >= HANDOFF_BLOCK;

function knownLaunchTokenId(chainId: number, tokenAddress: string): string {
  return `${chainId}-${tokenAddress.toLowerCase()}`;
}

function relevantV4PoolId(chainId: number, poolId: string): string {
  return `${chainId}-${poolId.toLowerCase()}`;
}

function relevantPoolId(chainId: number, address: string): string {
  return `${chainId}-${address.toLowerCase()}`;
}

interface KnownLaunchTokenReader { KnownLaunchToken: { get(id: string): Promise<unknown> } }

/** Pons tokens always launch before anyone can create a pool referencing them, and chain events
 * are processed in block order, so by the time a pool-creation event for a token is handled, that
 * token's KnownLaunchToken row (written from its own TokenLaunched event) already exists. */
async function involvesLaunchToken(
  context: KnownLaunchTokenReader, chainId: number, tokenA: string, tokenB: string,
): Promise<boolean> {
  const [a, b] = await Promise.all([
    context.KnownLaunchToken.get(knownLaunchTokenId(chainId, tokenA)),
    context.KnownLaunchToken.get(knownLaunchTokenId(chainId, tokenB)),
  ]);
  return a !== undefined || b !== undefined;
}


/** The factory contract is registered statically, so it also emits lifecycle events for launches that were created before this
 * deployment's start block. Those launches (and their curves/pools) are not indexed, so a transition for one is dropped instead of
 * being written as a row the app could never attach to a launch. */
async function isIndexedLaunch(context: KnownLaunchTokenReader, chainId: number, token: string): Promise<boolean> {
  return (await context.KnownLaunchToken.get(knownLaunchTokenId(chainId, token))) !== undefined;
}

indexer.onEvent(
  { contract: "PonsV1LegacyFactory", event: "TokenLaunched" },
  async ({ event, context }) => {
    if (isAtOrAfterHandoff(event.block.number)) {
      context.RawLaunch.set({
        id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
        chainId: event.chainId,
        tokenAddress: event.params.token.toLowerCase(),
        deployerAddress: event.params.deployer.toLowerCase(),
        pairTokenAddress: event.params.pairToken.toLowerCase(),
        poolAddress: event.params.pool.toLowerCase(),
        factoryAddress: event.srcAddress.toLowerCase(),
        blockNumber: BigInt(event.block.number),
        blockHash: event.block.hash,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
      });
    }
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, event.params.token),
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
    });
  },
);

indexer.contractRegister(
  { contract: "PonsV1LegacyFactory", event: "TokenLaunched" },
  async ({ event, context }) => {
    context.chain.PonsV3Pool.add(event.params.pool);
  },
);

// Same TokenLaunched event shape as PonsV1LegacyFactory, a different deployed factory instance
// (be/src/launchpads/pons/sourceRegistry.ts's 'pons-v1-active') — shares the RawLaunch entity and
// the PonsV3Pool wildcard pool registration; only factoryAddress differs per row, which the sync
// layer uses to attribute each launch to the right FactorySource.
indexer.onEvent(
  { contract: "PonsV1ActiveFactory", event: "TokenLaunched" },
  async ({ event, context }) => {
    if (isAtOrAfterHandoff(event.block.number)) {
      context.RawLaunch.set({
        id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
        chainId: event.chainId,
        tokenAddress: event.params.token.toLowerCase(),
        deployerAddress: event.params.deployer.toLowerCase(),
        pairTokenAddress: event.params.pairToken.toLowerCase(),
        poolAddress: event.params.pool.toLowerCase(),
        factoryAddress: event.srcAddress.toLowerCase(),
        blockNumber: BigInt(event.block.number),
        blockHash: event.block.hash,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
      });
    }
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, event.params.token),
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
    });
  },
);

indexer.contractRegister(
  { contract: "PonsV1ActiveFactory", event: "TokenLaunched" },
  async ({ event, context }) => {
    context.chain.PonsV3Pool.add(event.params.pool);
  },
);

indexer.onEvent(
  { contract: "PonsV3Pool", event: "Swap" },
  async ({ event, context }) => {
    if (!event.transaction.from) {
      throw new Error(`Missing transaction.from for swap ${event.transaction.hash}`);
    }
    context.RawSwap.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      poolAddress: event.srcAddress.toLowerCase(),
      txFrom: event.transaction.from.toLowerCase(),
      amount0: event.params.amount0,
      amount1: event.params.amount1,
      sqrtPriceX96: event.params.sqrtPriceX96,
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
      timestamp: event.block.timestamp,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Factory", event: "TokenLaunchedV2" },
  async ({ event, context }) => {
    if (isAtOrAfterHandoff(event.block.number)) {
      context.RawLaunchV2.set({
        id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
        chainId: event.chainId,
        tokenAddress: event.params.token.toLowerCase(),
        curveAddress: event.params.curve.toLowerCase(),
        deployerAddress: event.params.deployer.toLowerCase(),
        pairTokenAddress: event.params.pairToken.toLowerCase(),
        blockNumber: BigInt(event.block.number),
        blockHash: event.block.hash,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
      });
    }
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, event.params.token),
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Factory", event: "LaunchSwept" },
  async ({ event, context }) => {
    if (!isAtOrAfterHandoff(event.block.number)) return;
    if (!await isIndexedLaunch(context, event.chainId, event.params.token)) return;
    context.RawLifecycleTransition.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
      phase: 1,
      kind: "swept",
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Factory", event: "PoolGraduated" },
  async ({ event, context }) => {
    if (!isAtOrAfterHandoff(event.block.number)) return;
    if (!await isIndexedLaunch(context, event.chainId, event.params.token)) return;
    context.RawLifecycleTransition.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
      phase: 2,
      kind: "graduated",
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Factory", event: "LaunchGraduationRescued" },
  async ({ event, context }) => {
    if (!isAtOrAfterHandoff(event.block.number)) return;
    if (!await isIndexedLaunch(context, event.chainId, event.params.token)) return;
    context.RawLifecycleTransition.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      tokenAddress: event.params.token.toLowerCase(),
      phase: 3,
      kind: "rescued",
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
    });
  },
);

indexer.contractRegister(
  { contract: "PonsV2Factory", event: "TokenLaunchedV2" },
  async ({ event, context }) => {
    // The curve address comes directly from a Pons launch.
    context.chain.PonsV2Curve.add(event.params.curve);
  },
);

indexer.onEvent(
  { contract: "PonsV2Curve", event: "CurveBuy" },
  async ({ event, context }) => {
    if (!event.transaction.from) throw new Error(`Missing transaction.from for curve buy ${event.transaction.hash}`);
    context.RawCurveTrade.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      curveAddress: event.srcAddress.toLowerCase(),
      side: "buy",
      tokenAmountRaw: event.params.tokensOut,
      quoteAmountRaw: event.params.quoteIn,
      feeRaw: event.params.fee,
      taxRaw: event.params.tax,
      txFrom: event.transaction.from.toLowerCase(),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
      timestamp: event.block.timestamp,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Curve", event: "CurveSell" },
  async ({ event, context }) => {
    if (!event.transaction.from) throw new Error(`Missing transaction.from for curve sell ${event.transaction.hash}`);
    context.RawCurveTrade.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      curveAddress: event.srcAddress.toLowerCase(),
      side: "sell",
      tokenAmountRaw: event.params.tokensIn,
      quoteAmountRaw: event.params.quoteOut,
      feeRaw: event.params.fee,
      taxRaw: event.params.tax,
      txFrom: event.transaction.from.toLowerCase(),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
      timestamp: event.block.timestamp,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV2Curve", event: "BuybackLocked" },
  async ({ event, context }) => {
    if (!event.transaction.from) throw new Error(`Missing transaction.from for buyback ${event.transaction.hash}`);
    context.RawCurveBuyback.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      curveAddress: event.srcAddress.toLowerCase(),
      quoteSpentRaw: event.params.quoteSpent,
      tokensLockedRaw: event.params.tokensLocked,
      txFrom: event.transaction.from.toLowerCase(),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
      timestamp: event.block.timestamp,
    });
  },
);

const DEFAULT_PONS_V3_HOOK = "0xb496109611aafb4f4b3792fff19f7bc80e5d65cc";

// Pons V3 instant launches emit LaunchHook -> UniswapV4PoolManager.Initialize
// -> PonsV3MemeHook.PoolRegistered -> opening V4Swap -> TokenLaunchedInstant.
// Setting KnownLaunchToken inside LaunchHook ensures Initialize and the opening Swap in the same tx
// are captured even though TokenLaunchedInstant fires last.
indexer.onEvent(
  { contract: "PonsV3Factory", event: "LaunchHook" },
  async ({ event, context }) => {
    const tokenAddress = event.params.token.toLowerCase();
    const hookAddress = event.params.hook.toLowerCase();
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, tokenAddress),
      chainId: event.chainId,
      tokenAddress,
    });
    context.KnownV3LaunchHook.set({
      id: knownLaunchTokenId(event.chainId, tokenAddress),
      chainId: event.chainId,
      tokenAddress,
      hookAddress,
    });
  },
);

indexer.contractRegister(
  { contract: "PonsV3Factory", event: "LaunchHook" },
  async ({ event, context }) => {
    context.chain.PonsV3MemeHook.add(event.params.hook);
  },
);

indexer.onEvent(
  { contract: "PonsV3MemeHook", event: "PoolRegistered" },
  async ({ event, context }) => {
    const tokenAddress = event.params.memecoin.toLowerCase();
    const poolId = event.params.poolId.toLowerCase();
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, tokenAddress),
      chainId: event.chainId,
      tokenAddress,
    });
    context.RelevantV4Pool.set({
      id: relevantV4PoolId(event.chainId, poolId),
      chainId: event.chainId,
      poolId,
    });
    if (!isAtOrAfterHandoff(event.block.number)) return;
    context.RawV3PoolRegistered.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      poolId,
      tokenAddress,
      quoteTokenAddress: event.params.quoteToken.toLowerCase(),
      creatorAddress: event.params.creator.toLowerCase(),
      hookAddress: event.srcAddress.toLowerCase(),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
    });
  },
);

indexer.onEvent(
  { contract: "PonsV3Factory", event: "TokenLaunchedInstant" },
  async ({ event, context }) => {
    const tokenAddress = event.params.token.toLowerCase();
    if (isAtOrAfterHandoff(event.block.number)) {
      const knownHook = await context.KnownV3LaunchHook.get(knownLaunchTokenId(event.chainId, tokenAddress));
      context.RawLaunchV3.set({
        id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
        chainId: event.chainId,
        tokenAddress,
        deployerAddress: event.params.deployer.toLowerCase(),
        pairTokenAddress: event.params.pairToken.toLowerCase(),
        factoryAddress: event.srcAddress.toLowerCase(),
        hookAddress: knownHook?.hookAddress ?? DEFAULT_PONS_V3_HOOK,
        launchConfigId: event.params.launchConfigId,
        positionId: event.params.positionId,
        startTick: Number(event.params.startTick),
        blockNumber: BigInt(event.block.number),
        blockHash: event.block.hash,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
      });
    }
    context.KnownLaunchToken.set({
      id: knownLaunchTokenId(event.chainId, tokenAddress),
      chainId: event.chainId,
      tokenAddress,
    });
  },
);

indexer.onEvent(
  { contract: "UniswapV4PoolManager", event: "Initialize" },
  async ({ event, context }) => {
    // V4 has no per-pool contract to selectively watch (see RelevantV4Pool's schema comment), so
    // this is the only point where a V4 pool can be judged relevant — once seen here, its poolId
    // is remembered for every later V4Swap on it, whether or not this specific row is kept.
    if (!(await involvesLaunchToken(context, event.chainId, event.params.currency0, event.params.currency1))) return;
    context.RelevantV4Pool.set({
      id: relevantV4PoolId(event.chainId, event.params.id),
      chainId: event.chainId,
      poolId: event.params.id.toLowerCase(),
    });
    if (!isAtOrAfterHandoff(event.block.number)) return;
    context.RawV4Initialize.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      poolId: event.params.id.toLowerCase(),
      currency0: event.params.currency0.toLowerCase(),
      currency1: event.params.currency1.toLowerCase(),
      fee: Number(event.params.fee),
      tickSpacing: Number(event.params.tickSpacing),
      hooks: event.params.hooks.toLowerCase(),
      sqrtPriceX96: event.params.sqrtPriceX96,
      tick: Number(event.params.tick),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
    });
  },
);

indexer.onEvent(
  {
    // This alias has its own start block so Initialize can replay history while Swap starts at H.
    contract: "UniswapV4PoolManagerRealtime",
    event: "V4Swap",
  },
  async ({ event, context }) => {
    // V4Swap carries only `id`/`sender`, never currency0/currency1 (see RelevantV4Pool's schema
    // comment) — relevance was already decided at Initialize time and recorded under this poolId.
    const relevant = await context.RelevantV4Pool.get(relevantV4PoolId(event.chainId, event.params.id));
    if (!relevant) return;
    if (!event.transaction.from) throw new Error(`Missing transaction.from for V4 swap ${event.transaction.hash}`);
    context.RawV4Swap.set({
      id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
      chainId: event.chainId,
      poolId: event.params.id.toLowerCase(),
      sender: event.params.sender.toLowerCase(),
      txFrom: event.transaction.from.toLowerCase(),
      amount0: event.params.amount0,
      amount1: event.params.amount1,
      sqrtPriceX96: event.params.sqrtPriceX96,
      // liquidity/tick: kept in the schema (see RawSwap's comment above for why removing fields
      // requires a full reindex) but not stored — same unused-Uniswap-V3-internals reasoning.
      liquidity: 0n,
      tick: 0,
      fee: Number(event.params.fee),
      blockNumber: BigInt(event.block.number),
      blockHash: event.block.hash,
      txHash: event.transaction.hash,
      logIndex: event.logIndex,
      timestamp: event.block.timestamp,
    });
  },
);

// contractRegister cannot query KnownLaunchToken, so it registers every pool discovered by the
// factories. Their event streams start at H; handlers persist activity only for RelevantPool rows.
indexer.onEvent({ contract: "UniswapV3Factory", event: "PoolCreated" }, async ({ event, context }) => {
  if (!(await involvesLaunchToken(context, event.chainId, event.params.token0, event.params.token1))) return;
  context.RelevantPool.set({
    id: relevantPoolId(event.chainId, event.params.pool),
    chainId: event.chainId,
    address: event.params.pool.toLowerCase(),
  });
  if (isAtOrAfterHandoff(event.block.number)) context.RawV3PoolCreated.set({
    id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
    chainId: event.chainId, factoryAddress: event.srcAddress.toLowerCase(),
    poolAddress: event.params.pool.toLowerCase(), token0: event.params.token0.toLowerCase(),
    token1: event.params.token1.toLowerCase(), fee: Number(event.params.fee),
    tickSpacing: Number(event.params.tickSpacing), blockNumber: BigInt(event.block.number),
    blockHash: event.block.hash, txHash: event.transaction.hash, logIndex: event.logIndex,
  });
});
indexer.contractRegister({ contract: "UniswapV3Factory", event: "PoolCreated" }, async ({ event, context }) => {
  context.chain.UniswapV3Pool.add(event.params.pool);
});
indexer.onEvent({ contract: "UniswapV3Pool", event: "V3Swap" }, async ({ event, context }) => {
  const relevant = await context.RelevantPool.get(relevantPoolId(event.chainId, event.srcAddress));
  if (!relevant) return;
  if (!event.transaction.from) throw new Error(`Missing transaction.from for V3 swap ${event.transaction.hash}`);
  context.RawV3Swap.set({
    id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
    chainId: event.chainId, poolAddress: event.srcAddress.toLowerCase(),
    txFrom: event.transaction.from.toLowerCase(), sender: event.params.sender.toLowerCase(),
    amount0: event.params.amount0, amount1: event.params.amount1,
    sqrtPriceX96: event.params.sqrtPriceX96, fee: 0,
    blockNumber: BigInt(event.block.number), blockHash: event.block.hash,
    txHash: event.transaction.hash, logIndex: event.logIndex, timestamp: event.block.timestamp,
  });
});
indexer.onEvent({ contract: "UniswapV2Factory", event: "PairCreated" }, async ({ event, context }) => {
  if (!(await involvesLaunchToken(context, event.chainId, event.params.token0, event.params.token1))) return;
  context.RelevantPool.set({
    id: relevantPoolId(event.chainId, event.params.pair),
    chainId: event.chainId,
    address: event.params.pair.toLowerCase(),
  });
  if (isAtOrAfterHandoff(event.block.number)) context.RawV2PairCreated.set({
    id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
    chainId: event.chainId, factoryAddress: event.srcAddress.toLowerCase(),
    pairAddress: event.params.pair.toLowerCase(), token0: event.params.token0.toLowerCase(),
    token1: event.params.token1.toLowerCase(), blockNumber: BigInt(event.block.number),
    blockHash: event.block.hash, txHash: event.transaction.hash, logIndex: event.logIndex,
  });
});
indexer.contractRegister({ contract: "UniswapV2Factory", event: "PairCreated" }, async ({ event, context }) => {
  context.chain.UniswapV2Pair.add(event.params.pair);
});
indexer.onEvent({ contract: "UniswapV2Pair", event: "V2Swap" }, async ({ event, context }) => {
  const relevant = await context.RelevantPool.get(relevantPoolId(event.chainId, event.srcAddress));
  if (!relevant) return;
  if (!event.transaction.from) throw new Error(`Missing transaction.from for V2 swap ${event.transaction.hash}`);
  context.RawV2Swap.set({
    id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
    chainId: event.chainId, pairAddress: event.srcAddress.toLowerCase(),
    txFrom: event.transaction.from.toLowerCase(), sender: event.params.sender.toLowerCase(),
    amount0In: event.params.amount0In, amount1In: event.params.amount1In,
    amount0Out: event.params.amount0Out, amount1Out: event.params.amount1Out,
    blockNumber: BigInt(event.block.number), blockHash: event.block.hash,
    txHash: event.transaction.hash, logIndex: event.logIndex, timestamp: event.block.timestamp,
  });
});
indexer.onEvent({ contract: "UniswapV2Pair", event: "V2Sync" }, async ({ event, context }) => {
  const relevant = await context.RelevantPool.get(relevantPoolId(event.chainId, event.srcAddress));
  if (!relevant) return;
  context.RawV2Sync.set({
    id: `${event.chainId}-${event.block.hash}-${event.transaction.hash}-${event.logIndex}`,
    chainId: event.chainId, pairAddress: event.srcAddress.toLowerCase(),
    reserve0: event.params.reserve0, reserve1: event.params.reserve1,
    blockNumber: BigInt(event.block.number), blockHash: event.block.hash,
    txHash: event.transaction.hash, logIndex: event.logIndex,
  });
});
