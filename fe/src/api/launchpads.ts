/**
 * Single source of truth for launchpad presentation & defaults in the frontend.
 * Adding a new launchpad = register (or activate) its entry in `LAUNCHPAD_REGISTRY` below
 * and register its backend adapter config in `be/src/launchpads/registry.ts`.
 */
export interface LaunchpadMetadata {
  id: string;
  name: string;
  iconSrc: string;
  docsUrl: string | null;
  defaultChartCurrency: 'quote' | 'usd';
  active: boolean;
}

export const LAUNCHPAD_REGISTRY: Readonly<Record<string, LaunchpadMetadata>> = {
  pons: {
    id: 'pons',
    name: 'Pons',
    iconSrc: '/images/launchpads/pons.webp',
    docsUrl: 'https://docs.ponsfamily.com/',
    defaultChartCurrency: 'usd',
    active: true,
  },
  'full.fun': {
    id: 'full.fun',
    name: 'full.fun',
    iconSrc: '/images/launchpads/full-fun.svg',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  bow: {
    id: 'bow',
    name: 'Bow',
    iconSrc: '/images/launchpads/bow.png',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  noxa: {
    id: 'noxa',
    name: 'NOXA',
    iconSrc: '/images/launchpads/noxa.jpeg',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  bankr: {
    id: 'bankr',
    name: 'Bankr',
    iconSrc: '/images/launchpads/bankr.jpeg',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  'pools.xyz': {
    id: 'pools.xyz',
    name: 'pools.xyz',
    iconSrc: '/images/launchpads/pools-xyz.svg',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  'letscash.fun': {
    id: 'letscash.fun',
    name: 'letscash.fun',
    iconSrc: '/images/launchpads/letscash-fun.png',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  long: {
    id: 'long',
    name: 'Long',
    iconSrc: '/images/launchpads/long.webp',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
  varo: {
    id: 'varo',
    name: 'Varo',
    iconSrc: '/images/launchpads/varo.jpg',
    docsUrl: null,
    defaultChartCurrency: 'usd',
    active: false,
  },
};

export const ROADMAP_PLATFORMS = ['pons', 'full.fun', 'bow', 'noxa', 'bankr', 'pools.xyz', 'letscash.fun', 'long', 'varo'] as const;

export function getLaunchpadMetadata(platform: string): LaunchpadMetadata | undefined {
  return LAUNCHPAD_REGISTRY[platform.toLowerCase()];
}

export function launchpadName(platform: string): string {
  return getLaunchpadMetadata(platform)?.name ?? platform;
}

export function launchpadIconSrc(platform: string): string | undefined {
  return getLaunchpadMetadata(platform)?.iconSrc;
}

export function launchpadDocsUrl(platform: string): string | null {
  return getLaunchpadMetadata(platform)?.docsUrl ?? null;
}

export function launchpadDefaultCurrency(platform: string): 'quote' | 'usd' {
  return getLaunchpadMetadata(platform)?.defaultChartCurrency ?? 'quote';
}

export function launchpadOfficialPoolLabel(platform?: string | null): string {
  const name = platform ? launchpadName(platform) : 'Pons';
  return `Official ${name} pool`;
}

export function launchpadActivityLabel(activityKind: string, platform = 'pons'): string | null {
  const name = launchpadName(platform);
  if (activityKind === 'protocol_buyback') return `Buyback by ${name}`;
  if (activityKind === 'protocol_fee_conversion') return `Fee conversion by ${name}`;
  if (activityKind === 'protocol_internal') return `Internal ${name} transaction`;
  return null;
}
