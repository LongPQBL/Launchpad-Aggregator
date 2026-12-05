import { describe, expect, it } from 'vitest';
import {
  ROADMAP_PLATFORMS,
  getLaunchpadMetadata,
  launchpadActivityLabel,
  launchpadDefaultCurrency,
  launchpadDocsUrl,
  launchpadIconSrc,
  launchpadName,
  launchpadOfficialPoolLabel,
} from './launchpads';

describe('frontend launchpad registry', () => {
  it('registers Pons as active with docs, icon, USD chart default, and labels', () => {
    expect(ROADMAP_PLATFORMS).toContain('pons');
    expect(getLaunchpadMetadata('PONS')?.active).toBe(true);
    expect(launchpadName('pons')).toBe('Pons');
    expect(launchpadIconSrc('pons')).toBe('/images/launchpads/pons.webp');
    expect(launchpadDocsUrl('pons')).toBe('https://docs.ponsfamily.com/');
    expect(launchpadDefaultCurrency('pons')).toBe('usd');
    expect(launchpadOfficialPoolLabel('pons')).toBe('Official Pons pool');
    expect(launchpadActivityLabel('protocol_buyback', 'pons')).toBe('Buyback by Pons');
    expect(launchpadActivityLabel('protocol_fee_conversion', 'pons')).toBe('Fee conversion by Pons');
    expect(launchpadActivityLabel('protocol_internal', 'pons')).toBe('Internal Pons transaction');
    expect(launchpadActivityLabel('user_trade', 'pons')).toBeNull();
  });

  it('handles roadmap and unknown launchpads cleanly without Pons-specific fallbacks', () => {
    expect(launchpadName('noxa')).toBe('NOXA');
    expect(launchpadIconSrc('bow')).toBe('/images/launchpads/bow.png');
    expect(launchpadOfficialPoolLabel('bow')).toBe('Official Bow pool');
    expect(launchpadActivityLabel('protocol_buyback', 'bow')).toBe('Buyback by Bow');

    expect(launchpadName('other')).toBe('other');
    expect(launchpadIconSrc('other')).toBeUndefined();
    expect(launchpadDocsUrl('other')).toBeNull();
    expect(launchpadDefaultCurrency('other')).toBe('quote');
  });
});
