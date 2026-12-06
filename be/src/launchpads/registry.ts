import type { Address } from 'viem';
import type { LaunchpadPlatform, ProtocolVersion } from '../domain/types.js';
import { getPonsFactorySources, type FactorySource } from './pons/sourceRegistry.js';

export interface LaunchpadAuxiliarySource {
  /** Static `sources.id` row needed in Postgres (e.g. trade stream, curve stream, lifecycle stream). */
  id: string;
  /** Protocol version stored on the `sources` row. */
  version: ProtocolVersion;
  /** Factory `id` in `factories` whose `factory` address, `chainId` and `startBlock` this source inherits. */
  factoryId: string;
}

export interface LifecycleSourceMapping {
  chainId: number;
  platform: LaunchpadPlatform;
  protocolVersion: ProtocolVersion;
  sourceId: string;
}

export interface StaticSourceSeed {
  id: string;
  platform: LaunchpadPlatform;
  chainId: number;
  version: ProtocolVersion;
  factoryAddress: Address;
  startBlock: bigint;
}

/**
 * Declarative registry entry for one launchpad protocol.
 * Adding a new launchpad (e.g. `full.fun`, `bow`, `noxa`, or Pons V3 on another chain) means:
 *   1. Add its adapter + factory source list under `be/src/launchpads/<platform>/`.
 *   2. Register a `LaunchpadAdapterConfig` entry in `LAUNCHPAD_REGISTRY` below.
 *   3. Add its Envio contracts/handlers and FE metadata entry in `fe/src/api/launchpads.ts`.
 * Core API stores, coverage SQL, source seeding, and Envio config validation pick it up automatically.
 */
export interface LaunchpadAdapterConfig {
  platform: LaunchpadPlatform;
  displayName: string;
  docsUrl: string | null;
  defaultChartCurrency: 'quote' | 'usd';
  factories: readonly FactorySource[];
  auxiliarySources: readonly LaunchpadAuxiliarySource[];
  lifecycleSources: readonly LifecycleSourceMapping[];
  /** Optional prefix used for per-pool dynamic V4 venue source IDs (e.g. `'pons-v2-v4:'`). */
  v4SourceIdPrefix?: string;
  /** Optional additional per-pool dynamic V4 venue source ID prefixes (e.g. `'pons-v3-v4:'`). */
  additionalV4SourceIdPrefixes?: readonly string[];
  /** Optional canonical V4 hook contract per chain for launches graduating to Uniswap V4. */
  v4HooksByChain?: Readonly<Record<number, Address>>;
  /** Optional per-version V4 hook overrides per chain (e.g. Pons V3 instant-launch meme hook). */
  v4HooksByChainAndVersion?: Readonly<Record<number, Readonly<Record<string, Address>>>>;
  /** Optional Envio contract-name patterns validated by `sourceRegistryCheck.ts`. */
  envioContractPatterns: readonly RegExp[];
}

const ponsFactories = getPonsFactorySources();

export const ponsLaunchpadConfig: LaunchpadAdapterConfig = {
  platform: 'pons',
  displayName: 'Pons',
  docsUrl: 'https://docs.ponsfamily.com/',
  defaultChartCurrency: 'usd',
  factories: ponsFactories,
  auxiliarySources: [
    ...ponsFactories
      .filter((source) => source.version === 'v1')
      .map((source) => ({ id: `${source.id}-trades`, version: source.version, factoryId: source.id })),
    { id: 'pons-v2-curve', version: 'v2', factoryId: 'pons-v2' },
    { id: 'pons-v2-lifecycle', version: 'v2', factoryId: 'pons-v2' },
  ],
  lifecycleSources: [
    { chainId: 4663, platform: 'pons', protocolVersion: 'v2', sourceId: 'pons-v2-lifecycle' },
  ],
  v4SourceIdPrefix: 'pons-v2-v4:',
  additionalV4SourceIdPrefixes: ['pons-v3-v4:'],
  v4HooksByChain: {
    4663: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044',
  },
  v4HooksByChainAndVersion: {
    4663: {
      v2: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044',
      v3: '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc',
    },
  },
  envioContractPatterns: [/^PonsV\w+Factory$/],
};

export const LAUNCHPAD_REGISTRY: readonly LaunchpadAdapterConfig[] = [
  ponsLaunchpadConfig,
];

export function getLaunchpadConfig(platform: string): LaunchpadAdapterConfig | undefined {
  const normalized = platform.toLowerCase();
  return LAUNCHPAD_REGISTRY.find((entry) => entry.platform.toLowerCase() === normalized);
}

export function getRegisteredPlatforms(): readonly LaunchpadPlatform[] {
  return LAUNCHPAD_REGISTRY.map((entry) => entry.platform);
}

export function getAllFactorySources(filter: {
  chainId?: number;
  platform?: string;
  enabledOnly?: boolean;
} = {}): readonly FactorySource[] {
  const platformLower = filter.platform?.toLowerCase();
  return LAUNCHPAD_REGISTRY.flatMap((entry) => {
    if (platformLower && entry.platform.toLowerCase() !== platformLower) return [];
    return entry.factories.filter((source) =>
      (filter.chainId === undefined || source.chainId === filter.chainId)
      && (!filter.enabledOnly || source.enabled));
  });
}

export function getFactorySourceById(sourceId: string): FactorySource | undefined {
  return getAllFactorySources().find((source) => source.id === sourceId);
}

export function getFactorySourceByAddress(chainId: number, address: string): FactorySource | undefined {
  const lower = address.toLowerCase();
  return getAllFactorySources({ chainId }).find((source) => source.factory.toLowerCase() === lower);
}

/**
 * Every static `sources` row (factories + auxiliary trade/curve/lifecycle streams) for `chainId`
 * across all registered launchpads. Used by DB seeding (`ensureSources`) and coverage checks.
 */
export function getAllStaticSourceSeeds(chainId?: number): readonly StaticSourceSeed[] {
  const seeds: StaticSourceSeed[] = [];
  for (const entry of LAUNCHPAD_REGISTRY) {
    const factoryById = new Map(entry.factories.map((source) => [source.id, source]));
    for (const source of entry.factories) {
      if (chainId !== undefined && source.chainId !== chainId) continue;
      seeds.push({
        id: source.id,
        platform: entry.platform,
        chainId: source.chainId,
        version: source.version,
        factoryAddress: source.factory,
        startBlock: source.startBlock,
      });
    }
    for (const aux of entry.auxiliarySources) {
      const parent = factoryById.get(aux.factoryId);
      if (!parent) continue;
      if (chainId !== undefined && parent.chainId !== chainId) continue;
      seeds.push({
        id: aux.id,
        platform: entry.platform,
        chainId: parent.chainId,
        version: aux.version,
        factoryAddress: parent.factory,
        startBlock: parent.startBlock,
      });
    }
  }
  return seeds;
}

export function getBaseSourceIds(chainId?: number): readonly string[] {
  return getAllStaticSourceSeeds(chainId).map((seed) => seed.id);
}

export function getLifecycleSourceMappings(): readonly LifecycleSourceMapping[] {
  return LAUNCHPAD_REGISTRY.flatMap((entry) => entry.lifecycleSources);
}

export function getV4SourceIdPrefixes(): readonly string[] {
  return LAUNCHPAD_REGISTRY.flatMap((entry) => [
    ...(entry.v4SourceIdPrefix ? [entry.v4SourceIdPrefix] : []),
    ...(entry.additionalV4SourceIdPrefixes ?? []),
  ]);
}

export function getLaunchpadV4Hook(platform: string, chainId: number, protocolVersion?: string): Address | undefined {
  const config = getLaunchpadConfig(platform);
  if (!config) return undefined;
  if (protocolVersion) {
    const versioned = config.v4HooksByChainAndVersion?.[chainId]?.[protocolVersion.toLowerCase()];
    if (versioned) return versioned;
  }
  return config.v4HooksByChain?.[chainId];
}

export function getLaunchpadV4Hooks(platform: string, chainId: number): readonly Address[] {
  const config = getLaunchpadConfig(platform);
  if (!config) return [];
  const hooks = new Set<Address>();
  const primary = config.v4HooksByChain?.[chainId];
  if (primary) hooks.add(primary.toLowerCase() as Address);
  const byVersion = config.v4HooksByChainAndVersion?.[chainId];
  if (byVersion) {
    for (const hook of Object.values(byVersion)) hooks.add(hook.toLowerCase() as Address);
  }
  return [...hooks];
}

/** Resolves which launchpad owns a static or dynamic `sources.id` row. */
export function getLaunchpadSourcePlatform(sourceId: string): LaunchpadPlatform | undefined {
  for (const entry of LAUNCHPAD_REGISTRY) {
    if (entry.factories.some((source) => source.id === sourceId)) return entry.platform;
    if (entry.auxiliarySources.some((aux) => aux.id === sourceId)) return entry.platform;
    if (entry.v4SourceIdPrefix && sourceId.startsWith(entry.v4SourceIdPrefix)) return entry.platform;
    if (entry.additionalV4SourceIdPrefixes?.some((prefix) => sourceId.startsWith(prefix))) return entry.platform;
  }
  return undefined;
}

export function getEnvioContractPatterns(): readonly RegExp[] {
  return LAUNCHPAD_REGISTRY.flatMap((entry) => entry.envioContractPatterns);
}
