import { toEventSelector, type Address, type Hash } from 'viem';
import type { LaunchpadPlatform, ProtocolVersion } from '../../domain/types.js';

export interface FactorySource {
  id: string;
  platform: LaunchpadPlatform;
  chainId: number;
  version: ProtocolVersion;
  factory: Address;
  startBlock: bigint;
  launchTopic: Hash;
  launchEventSignature: string;
  envioContractName: string;
  /** Envio handler event name (defaults to `TokenLaunchedV2` for v2 and `TokenLaunched` otherwise). */
  envioLaunchEventName?: string;
  enabled: boolean;
  registryVersion: number;
}

const v1LaunchEventSignature = 'TokenLaunched(address,address,address,address,address,uint256,uint256,uint256,uint256,uint256)';
const v2LaunchEventSignature = 'TokenLaunched(address,address,address,address,uint256,uint256)';
const v3LaunchEventSignature = 'TokenLaunchedInstant(address,address,address,uint256,uint256,int24)';
const v1LaunchTopic = toEventSelector(v1LaunchEventSignature);
const v2LaunchTopic = toEventSelector(v2LaunchEventSignature);
const v3LaunchTopic = toEventSelector(v3LaunchEventSignature);

const sources: readonly FactorySource[] = [
  {
    id: 'pons-v1-legacy',
    platform: 'pons',
    chainId: 4663,
    version: 'v1',
    factory: '0x0c37a24F5D23A486FA692d1500881d698B1F77a4',
    startBlock: 8600612n,
    launchTopic: v1LaunchTopic,
    launchEventSignature: v1LaunchEventSignature,
    envioContractName: 'PonsV1LegacyFactory',
    envioLaunchEventName: 'TokenLaunched',
    enabled: true,
    registryVersion: 1,
  },
  {
    id: 'pons-v1-active',
    platform: 'pons',
    chainId: 4663,
    version: 'v1',
    factory: '0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB',
    startBlock: 8991118n,
    launchTopic: v1LaunchTopic,
    launchEventSignature: v1LaunchEventSignature,
    envioContractName: 'PonsV1ActiveFactory',
    envioLaunchEventName: 'TokenLaunched',
    enabled: true,
    registryVersion: 1,
  },
  {
    id: 'pons-v2',
    platform: 'pons',
    chainId: 4663,
    version: 'v2',
    factory: '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e',
    startBlock: 26841846n,
    launchTopic: v2LaunchTopic,
    launchEventSignature: v2LaunchEventSignature,
    envioContractName: 'PonsV2Factory',
    envioLaunchEventName: 'TokenLaunchedV2',
    enabled: true,
    registryVersion: 1,
  },
  {
    id: 'pons-v3',
    platform: 'pons',
    chainId: 4663,
    version: 'v3',
    factory: '0x134216dE473810945cD63d6c874e7a5c42E64ced',
    startBlock: 123303913n,
    launchTopic: v3LaunchTopic,
    launchEventSignature: v3LaunchEventSignature,
    envioContractName: 'PonsV3Factory',
    envioLaunchEventName: 'TokenLaunchedInstant',
    enabled: true,
    registryVersion: 1,
  },
];

export function getPonsFactorySources(): readonly FactorySource[] {
  return sources;
}
