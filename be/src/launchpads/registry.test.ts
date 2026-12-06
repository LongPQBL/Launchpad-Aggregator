import { describe, expect, it } from 'vitest';
import {
  LAUNCHPAD_REGISTRY,
  getAllFactorySources,
  getAllStaticSourceSeeds,
  getBaseSourceIds,
  getEnvioContractPatterns,
  getFactorySourceByAddress,
  getFactorySourceById,
  getLaunchpadConfig,
  getLaunchpadSourcePlatform,
  getLaunchpadV4Hook,
  getLifecycleSourceMappings,
  getRegisteredPlatforms,
  getV4SourceIdPrefixes,
} from './registry.js';
import { launchCoverageSql } from '../coverage/launchCoverageSql.js';

describe('launchpad registry', () => {
  it('registers Pons as the initial launchpad with its factories, auxiliary streams, lifecycle, and V4 hook', () => {
    expect(getRegisteredPlatforms()).toContain('pons');
    expect(LAUNCHPAD_REGISTRY.length).toBeGreaterThanOrEqual(1);
    expect(getLaunchpadConfig('PONS')?.platform).toBe('pons');
    expect(getLaunchpadConfig('unknown-launchpad')).toBeUndefined();

    expect(getAllFactorySources({ chainId: 4663, platform: 'pons', enabledOnly: true }).map((s) => s.id)).toEqual([
      'pons-v1-legacy',
      'pons-v1-active',
      'pons-v2',
      'pons-v3',
    ]);
    expect(getAllFactorySources({ chainId: 8453 })).toEqual([]);
    expect(getFactorySourceById('pons-v2')?.version).toBe('v2');
    expect(getFactorySourceById('pons-v3')?.version).toBe('v3');
    expect(getFactorySourceByAddress(4663, '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e')?.id).toBe('pons-v2');
    expect(getFactorySourceByAddress(4663, '0x134216dE473810945cD63d6c874e7a5c42E64ced')?.id).toBe('pons-v3');
    expect(getLaunchpadV4Hook('pons', 4663)).toBe('0xe5e702641ea86f4ae6cc3cdaed2b886f976be044');
    expect(getLaunchpadV4Hook('pons', 4663, 'v3')).toBe('0xb496109611aafb4f4b3792fff19f7bc80e5d65cc');
    expect(getLaunchpadV4Hook('pons', 8453)).toBeUndefined();
  });

  it('derives static source seeds, base source IDs, and platform ownership from the registry', () => {
    const seeds = getAllStaticSourceSeeds(4663);
    expect(seeds.map((s) => s.id)).toEqual([
      'pons-v1-legacy',
      'pons-v1-active',
      'pons-v2',
      'pons-v3',
      'pons-v1-legacy-trades',
      'pons-v1-active-trades',
      'pons-v2-curve',
      'pons-v2-lifecycle',
    ]);
    expect(getBaseSourceIds(4663)).toEqual(seeds.map((s) => s.id));
    expect(getAllStaticSourceSeeds(8453)).toEqual([]);

    expect(getLaunchpadSourcePlatform('pons-v1-active')).toBe('pons');
    expect(getLaunchpadSourcePlatform('pons-v2-curve')).toBe('pons');
    expect(getLaunchpadSourcePlatform('pons-v3')).toBe('pons');
    expect(getLaunchpadSourcePlatform('pons-v2-v4:0x1234')).toBe('pons');
    expect(getLaunchpadSourcePlatform('pons-v3-v4:0x1234')).toBe('pons');
    expect(getLaunchpadSourcePlatform('other-source')).toBeUndefined();
    expect(getV4SourceIdPrefixes()).toContain('pons-v2-v4:');
    expect(getV4SourceIdPrefixes()).toContain('pons-v3-v4:');
    expect(getEnvioContractPatterns().some((pattern) => pattern.test('PonsV2Factory'))).toBe(true);
    expect(getEnvioContractPatterns().some((pattern) => pattern.test('PonsV3Factory'))).toBe(true);
  });

  it('wires registered lifecycle sources and per-chain safe head into launchCoverageSql', () => {
    expect(getLifecycleSourceMappings()).toEqual([
      { chainId: 4663, platform: 'pons', protocolVersion: 'v2', sourceId: 'pons-v2-lifecycle' },
    ]);
    const singleChainSql = launchCoverageSql(4);
    expect(singleChainSql).toContain("l.platform = 'pons' AND l.protocol_version = 'v2'");
    expect(singleChainSql).toContain('$4::bigint');

    const multiChainSql = launchCoverageSql('per_chain');
    expect(multiChainSql).toContain('WHERE chain_id = l.chain_id');
    expect(multiChainSql).not.toContain('observed_blocks WHERE chain_id = 4663');
    expect(multiChainSql).toContain("WHERE l.chain_id = 4663 AND l.platform = 'pons' AND l.protocol_version = 'v2'");
    expect(multiChainSql).toContain('LEFT JOIN sources src ON src.id = req.id AND src.chain_id = l.chain_id');
  });
});
