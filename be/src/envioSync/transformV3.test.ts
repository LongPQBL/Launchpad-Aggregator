import { describe, expect, it, vi } from 'vitest';
import { getPonsFactorySources } from '../launchpads/pons/sourceRegistry.js';
import { derivePonsV3V4PoolId, PONS_V3_DEFAULT_HOOK } from '../launchpads/pons/v3/adapter.js';
import { readLensSnapshot } from '../pools/lens.js';
import {
  envioRawLaunchV3ToEvent,
  hydrateV3LaunchFromEnvio,
  openV3V4Venue,
  verifyV3V4PoolFromEnvio,
  type EnvioRawLaunchV3Row,
} from './transformV3.js';
import { hydrateV4SwapFromDecoded, type EnvioRawV4InitializeRow } from './transformV4.js';

const v3Factory = getPonsFactorySources().find((source) => source.version === 'v3')!;

// Real live mainnet Pons V3 launch ("Asian Lives Matter" / ALM, block 131336945, Robinhood Chain 4663).
const ALM_TOKEN = '0x38781b467B5f518a0d8477fB00371E9eBaC5f6b5';
const ALM_DEPLOYER = '0xbE2dA3f2D3cdeA2d281329b792bB1d8ccf965c79';
const ALM_POOL_ID = '0x600843f0caaa21ff86070de1b8a933d3ae17a9d6bc07d486748b7b16f0359cd4';
const ALM_TX_HASH = '0x5fddc2ffd9f25b65144b006c8a02618bcd1b06cd7d189ef25b135a20d4c96347';
const ALM_BLOCK_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';

const rawAlmLaunch: EnvioRawLaunchV3Row = {
  chainId: 4663,
  tokenAddress: ALM_TOKEN,
  deployerAddress: ALM_DEPLOYER,
  pairTokenAddress: '0x0000000000000000000000000000000000000000',
  factoryAddress: v3Factory.factory,
  hookAddress: PONS_V3_DEFAULT_HOOK,
  launchConfigId: 0n,
  positionId: 4438641n,
  startTick: 202000,
  blockNumber: 131336945n,
  blockHash: ALM_BLOCK_HASH,
  txHash: ALM_TX_HASH,
  logIndex: 23,
};

const rawAlmInit: EnvioRawV4InitializeRow = {
  poolId: ALM_POOL_ID,
  currency0: '0x0000000000000000000000000000000000000000',
  currency1: ALM_TOKEN.toLowerCase(),
  fee: 0,
  tickSpacing: 200,
  hooks: PONS_V3_DEFAULT_HOOK,
  blockNumber: 131336945n,
  blockHash: ALM_BLOCK_HASH,
  txHash: ALM_TX_HASH,
  logIndex: 6,
};

describe('Pons V3 instant-launch Envio transforms', () => {
  it('hydrates a V3 launch and reproduces the real on-chain ALM V4 pool ID exactly', () => {
    const event = envioRawLaunchV3ToEvent(rawAlmLaunch);
    const launch = hydrateV3LaunchFromEnvio(event, v3Factory, { name: 'Asian Lives Matter', symbol: 'ALM', decimals: 18 }, {
      address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18,
    });
    expect(launch.protocolVersion).toBe('v3');
    expect(launch.lifecycleStatus).toBe('graduated');
    expect(launch.sourceId).toBe('pons-v3');
    expect(launch.tokenAddress).toBe(ALM_TOKEN.toLowerCase());

    const evidence = verifyV3V4PoolFromEnvio(rawAlmInit, launch, ALM_BLOCK_HASH);
    expect(evidence).not.toBeNull();
    expect(evidence!.poolId).toBe(ALM_POOL_ID);
    expect(evidence!.sourceId).toBe(`pons-v3-v4:${ALM_POOL_ID}`);

    const venue = openV3V4Venue(launch, evidence!, { blockNumber: rawAlmInit.blockNumber, logIndex: rawAlmInit.logIndex });
    expect(venue.official).toBe(true);
    expect(venue.kind).toBe('v4_pool');
    expect(venue.ref).toBe(ALM_POOL_ID);
    expect(venue.sourceId).toBe(`pons-v3-v4:${ALM_POOL_ID}`);
  });

  it('rejects mismatched txHash, blockHash, zero hook, or spoofed poolId on V3 Initialize', () => {
    const launch = hydrateV3LaunchFromEnvio(envioRawLaunchV3ToEvent(rawAlmLaunch), v3Factory, null, {
      address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18,
    });
    expect(verifyV3V4PoolFromEnvio({ ...rawAlmInit, txHash: '0x' + '2'.repeat(64) }, launch, ALM_BLOCK_HASH)).toBeNull();
    expect(verifyV3V4PoolFromEnvio({ ...rawAlmInit, blockHash: '0x' + '3'.repeat(64) }, launch, ALM_BLOCK_HASH)).toBeNull();
    expect(verifyV3V4PoolFromEnvio({ ...rawAlmInit, hooks: '0x0000000000000000000000000000000000000000' }, launch, ALM_BLOCK_HASH)).toBeNull();
    expect(verifyV3V4PoolFromEnvio({ ...rawAlmInit, poolId: '0x' + '4'.repeat(64) }, launch, ALM_BLOCK_HASH)).toBeNull();

    // Attacker bundling an Initialize with an arbitrary non-Pons hook in the same tx (even with a valid poolId hash!) must be rejected.
    const attackerHook = '0x9999999999999999999999999999999999999999';
    const attackerPoolId = derivePonsV3V4PoolId(launch, { fee: 3000, tickSpacing: 60 }, attackerHook);
    expect(verifyV3V4PoolFromEnvio({
      ...rawAlmInit, hooks: attackerHook, fee: 3000, tickSpacing: 60, poolId: attackerPoolId,
    }, launch, ALM_BLOCK_HASH)).toBeNull();
  });

  it('accepts audited Pons V3 MemeHook in readLensSnapshot when hook holds zero own funds and only BEFORE_SWAP_RETURNS_DELTA is set', async () => {
    const client = {
      chain: { id: 4663 },
      readContract: vi.fn().mockResolvedValue({
        sqrtPriceX96: 1927678248329847372080333878109930n,
        currentTick: 202000,
        activeLiquidity: 1_000_000_000_000n,
        coreAmount0: 980_094_256_019_394n,
        coreAmount1: 999_420_136_375_788_543_348_554_160n,
        hookReserves0: 0n,
        hookReserves1: 0n,
        hookEffective0: 0n,
        hookEffective1: 0n,
        hookPermissions: 0x25cc, // exact live PonsV3MemeHook bitmask (Bit 3 BEFORE_SWAP_RETURNS_DELTA set, liquidity delta bits 0)
        hasCustomAccounting: true,
        ticksTraversed: 2,
      }),
    };
    const snap = await readLensSnapshot(client, {
      chainId: 4663,
      currency0: '0x0000000000000000000000000000000000000000',
      currency1: ALM_TOKEN.toLowerCase(),
      fee: 0,
      tick_spacing: 200,
      hooks: PONS_V3_DEFAULT_HOOK,
    }, 131336945n);
    expect(snap).not.toBeNull();
    expect(snap?.coreAmount0).toBe(980_094_256_019_394n);

    // An unknown third-party hook with identical custom accounting flags must still be rejected (fail closed).
    const rejected = await readLensSnapshot(client, {
      chainId: 4663,
      currency0: '0x0000000000000000000000000000000000000000',
      currency1: ALM_TOKEN.toLowerCase(),
      fee: 0,
      tick_spacing: 200,
      hooks: '0x8888888888888888888888888888888888888888',
    }, 131336945n);
    expect(rejected).toBeNull();
  });

  it('classifies V3 opening launch-tx dev buy as user_trade while keeping post-launch hook swaps as protocol activity', () => {
    const launch = hydrateV3LaunchFromEnvio(envioRawLaunchV3ToEvent(rawAlmLaunch), v3Factory, { name: 'ALM', symbol: 'ALM', decimals: 18 }, {
      address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18,
    });
    const evidence = verifyV3V4PoolFromEnvio(rawAlmInit, launch, ALM_BLOCK_HASH)!;
    const venue = openV3V4Venue(launch, evidence, { blockNumber: 131336945n, logIndex: 6 });

    // Real mainnet pattern: PonsV3Factory routes the deployer's opening purchase through PonsV3MemeHook
    // inside `launchTxHash`. It must be classified as `user_trade`, NOT `protocol_buyback`.
    const openingDevBuy = hydrateV4SwapFromDecoded({
      poolId: ALM_POOL_ID,
      sender: PONS_V3_DEFAULT_HOOK,
      txFrom: ALM_DEPLOYER,
      amount0: -17_500_000_000_000_000n,
      amount1: 10_253_495n * 10n ** 18n,
      sqrtPriceX96: 1907912807796202847069025776147217n,
      blockNumber: 131336945n,
      blockHash: ALM_BLOCK_HASH,
      txHash: ALM_TX_HASH,
      logIndex: 18,
      timestamp: 1796548144,
    }, venue, launch, 18, PONS_V3_DEFAULT_HOOK);
    expect(openingDevBuy?.side).toBe('buy');
    expect(openingDevBuy?.activityKind).toBe('user_trade');
    expect(openingDevBuy?.priceNumeratorRaw).not.toBeNull();

    const userBuy = hydrateV4SwapFromDecoded({
      poolId: ALM_POOL_ID,
      sender: '0x1111111111111111111111111111111111111111',
      txFrom: ALM_DEPLOYER,
      amount0: -10_000_000_000_000_000n, // -0.01 ETH paid by user
      amount1: 5_000_000n * 10n ** 18n,  // +5M ALM out to user
      sqrtPriceX96: 1927678248329847372080333878109930n,
      blockNumber: 131336946n,
      blockHash: ALM_BLOCK_HASH,
      txHash: '0x' + 'a'.repeat(64),
      logIndex: 1,
      timestamp: 1796548146,
    }, venue, launch, 18, PONS_V3_DEFAULT_HOOK);
    expect(userBuy?.side).toBe('buy');
    expect(userBuy?.activityKind).toBe('user_trade');
    expect(userBuy?.priceNumeratorRaw).not.toBeNull();

    const laterTx = '0x' + 'b'.repeat(64);
    const hookFeeSell = hydrateV4SwapFromDecoded({
      poolId: ALM_POOL_ID,
      sender: PONS_V3_DEFAULT_HOOK,
      txFrom: ALM_DEPLOYER,
      amount0: 5_000_000_000_000_000n,
      amount1: -2_500_000n * 10n ** 18n,
      sqrtPriceX96: 1927678248329847372080333878109930n,
      blockNumber: 131336950n,
      blockHash: ALM_BLOCK_HASH,
      txHash: laterTx,
      logIndex: 19,
      timestamp: 1796548150,
    }, venue, launch, 18, PONS_V3_DEFAULT_HOOK);
    expect(hookFeeSell?.side).toBe('sell');
    expect(hookFeeSell?.activityKind).toBe('protocol_fee_conversion');

    const hookBuyback = hydrateV4SwapFromDecoded({
      poolId: ALM_POOL_ID,
      sender: PONS_V3_DEFAULT_HOOK,
      txFrom: ALM_DEPLOYER,
      amount0: -5_000_000_000_000_000n,
      amount1: 2_500_000n * 10n ** 18n,
      sqrtPriceX96: 1927678248329847372080333878109930n,
      blockNumber: 131336951n,
      blockHash: ALM_BLOCK_HASH,
      txHash: '0x' + 'c'.repeat(64),
      logIndex: 20,
      timestamp: 1796548152,
    }, venue, launch, 18, PONS_V3_DEFAULT_HOOK);
    expect(hookBuyback?.side).toBe('buy');
    expect(hookBuyback?.activityKind).toBe('protocol_buyback');
  });
});
