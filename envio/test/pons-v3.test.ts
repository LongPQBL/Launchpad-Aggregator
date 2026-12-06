import { describe, expect, it } from 'vitest';
import { createTestIndexer } from 'envio';

const v3Factory = '0x134216de473810945cd63d6c874e7a5c42e64ced' as const;
const defaultHook = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc' as const;
const upgradedHook = '0x9999999999999999999999999999999999999999' as const;
const poolManager = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as const;
const zeroAddress = '0x0000000000000000000000000000000000000000' as const;

// Real live mainnet Pons V3 instant launch ("Unliq Finance" / UNLIQ, block 131564461, Robinhood Chain 4663).
const token = '0x222748a7829397c75f676ba66f91f23ac7cdda61' as const;
const deployer = '0xada0df2b3ad17eb4f23d169fe2951e2cae3408f5' as const;
const poolId = '0x2ed109f5daca48c892427c8bff67c734b14385bf84ba085c86cff57650f76088' as const;
const launchTx = '0x026d5cd8d49cb6981a7bf3e133db0cb33d232300a4cb97f0c45cfc7c24178509' as const;

describe('Pons V3 instant-launch Envio handlers (EventHandlersRealtime)', () => {
  it('captures LaunchHook -> Initialize -> PoolRegistered -> opening V4Swap -> TokenLaunchedInstant in exact mainnet log order', async () => {
    const indexer = createTestIndexer();
    await indexer.process({
      chains: {
        4663: {
          simulate: [
            {
              contract: 'PonsV3Factory',
              event: 'LaunchHook',
              srcAddress: v3Factory,
              block: { number: 131564461 },
              transaction: { hash: launchTx, from: deployer },
              logIndex: 1,
              params: { token, hook: defaultHook },
            },
            {
              contract: 'UniswapV4PoolManager',
              event: 'Initialize',
              srcAddress: poolManager,
              block: { number: 131564461 },
              transaction: { hash: launchTx, from: deployer },
              logIndex: 2,
              params: {
                id: poolId,
                currency0: zeroAddress,
                currency1: token,
                fee: 0n,
                tickSpacing: 200n,
                hooks: defaultHook,
                sqrtPriceX96: 1927678248329847372080333878109930n,
                tick: 202000n,
              },
            },
            {
              contract: 'PonsV3MemeHook',
              event: 'PoolRegistered',
              srcAddress: defaultHook,
              block: { number: 131564461 },
              transaction: { hash: launchTx, from: deployer },
              logIndex: 3,
              params: {
                poolId,
                memecoin: token,
                quoteToken: zeroAddress,
                creator: deployer,
              },
            },
            {
              contract: 'UniswapV4PoolManagerRealtime',
              event: 'V4Swap',
              srcAddress: poolManager,
              block: { number: 131564461 },
              transaction: { hash: launchTx, from: deployer },
              logIndex: 14,
              params: {
                id: poolId,
                sender: defaultHook,
                amount0: -17500000000000000n,
                amount1: 10253495649893558593785172n,
                sqrtPriceX96: 1907912807796202847069025776147217n,
                liquidity: 41100304256121642060962n,
                tick: 201793n,
                fee: 0n,
              },
            },
            {
              contract: 'PonsV3Factory',
              event: 'TokenLaunchedInstant',
              srcAddress: v3Factory,
              block: { number: 131564461 },
              transaction: { hash: launchTx, from: deployer },
              logIndex: 19,
              params: {
                token,
                deployer,
                pairToken: zeroAddress,
                launchConfigId: 0n,
                positionId: 4440546n,
                startTick: 202000n,
              },
            },
          ],
        },
      },
    });

    const launches = await indexer.RawLaunchV3.getAll();
    expect(launches).toHaveLength(1);
    expect(launches[0].tokenAddress).toBe(token);
    expect(launches[0].deployerAddress).toBe(deployer);
    expect(launches[0].pairTokenAddress).toBe(zeroAddress);
    expect(launches[0].factoryAddress).toBe(v3Factory);
    expect(launches[0].hookAddress).toBe(defaultHook);
    expect(launches[0].startTick).toBe(202000);

    const registered = await indexer.RawV3PoolRegistered.getAll();
    expect(registered).toHaveLength(1);
    expect(registered[0].poolId).toBe(poolId);
    expect(registered[0].tokenAddress).toBe(token);

    const inits = await indexer.RawV4Initialize.getAll();
    expect(inits).toHaveLength(1);
    expect(inits[0].poolId).toBe(poolId);
    expect(inits[0].fee).toBe(0);
    expect(inits[0].tickSpacing).toBe(200);
    expect(inits[0].hooks).toBe(defaultHook);

    const swaps = await indexer.RawV4Swap.getAll();
    expect(swaps).toHaveLength(1);
    expect(swaps[0].poolId).toBe(poolId);
    expect(swaps[0].sender).toBe(defaultHook);
    expect(swaps[0].txFrom).toBe(deployer);
    expect(swaps[0].amount0).toBe(-17500000000000000n);
  });

  it('records per-launch upgraded hooks from LaunchHook and ignores unrelated V4 pools', async () => {
    const indexer = createTestIndexer();
    const token2 = '0x3333333333333333333333333333333333333333' as const;
    const otherPoolId = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;

    await indexer.process({
      chains: {
        4663: {
          simulate: [
            {
              contract: 'PonsV3Factory',
              event: 'LaunchHook',
              srcAddress: v3Factory,
              block: { number: 131564500 },
              transaction: { from: deployer },
              logIndex: 1,
              params: { token: token2, hook: upgradedHook },
            },
            {
              contract: 'PonsV3Factory',
              event: 'TokenLaunchedInstant',
              srcAddress: v3Factory,
              block: { number: 131564500 },
              transaction: { from: deployer },
              logIndex: 5,
              params: {
                token: token2,
                deployer,
                pairToken: zeroAddress,
                launchConfigId: 0n,
                positionId: 4440600n,
                startTick: 202000n,
              },
            },
            {
              contract: 'UniswapV4PoolManager',
              event: 'Initialize',
              srcAddress: poolManager,
              block: { number: 131564501 },
              params: {
                id: otherPoolId,
                currency0: '0x6666666666666666666666666666666666666666',
                currency1: '0x7777777777777777777777777777777777777777',
                fee: 3000n,
                tickSpacing: 60n,
                hooks: zeroAddress,
                sqrtPriceX96: 2n ** 96n,
                tick: 0n,
              },
            },
          ],
        },
      },
    });

    const launches = await indexer.RawLaunchV3.getAll();
    expect(launches).toHaveLength(1);
    expect(launches[0].hookAddress).toBe(upgradedHook);
    expect(indexer.chains[4663].PonsV3MemeHook.addresses.map((a) => a.toLowerCase())).toContain(upgradedHook);
    expect(await indexer.RawV4Initialize.getAll()).toHaveLength(0);
  });
});
