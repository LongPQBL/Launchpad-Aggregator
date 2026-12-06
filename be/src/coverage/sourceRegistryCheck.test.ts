import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getPonsFactorySources } from '../launchpads/pons/sourceRegistry.js';
import { configuredFactoryHandlerPaths, validateLaunchSourceConfig } from './sourceRegistryCheck.js';

const config = readFileSync(new URL('../../../envio/config.yaml', import.meta.url), 'utf8');
const handlerPaths = configuredFactoryHandlerPaths(config);
const handlers = handlerPaths.map((relativePath) => readFileSync(new URL(`../../../envio/${relativePath}`, import.meta.url), 'utf8')).join('\n');
const coreHandlers = readFileSync(new URL('../../../envio/src/EventHandlersCore.ts', import.meta.url), 'utf8');
const window10mConfig = readFileSync(new URL('../../../envio/config.cloud.pons-window-10m.yaml', import.meta.url), 'utf8');
const window10mHandlers = readFileSync(new URL('../../../envio/src/EventHandlersRecent10mWindow.ts', import.meta.url), 'utf8');
const sources = getPonsFactorySources();

describe('Pons launch source registry', () => {
  it('matches V1, V2, and V3 factories to Envio config and handlers', () => {
    expect(sources.map((s) => [s.id, s.startBlock])).toEqual([
      ['pons-v1-legacy', 8600612n], ['pons-v1-active', 8991118n], ['pons-v2', 26841846n], ['pons-v3', 123303913n],
    ]);
    expect(sources.every((s) => s.enabled && s.registryVersion === 1)).toBe(true);
    expect(sources[0]?.launchTopic).toBe(sources[1]?.launchTopic);
    expect(sources[2]?.launchTopic).not.toBe(sources[0]?.launchTopic);
    expect(sources[3]?.launchTopic).not.toBe(sources[2]?.launchTopic);
    expect(handlerPaths.length).toBeGreaterThan(0);
    expect(validateLaunchSourceConfig(sources, config, handlers)).toEqual([]);
    expect(validateLaunchSourceConfig(sources, config, coreHandlers)).toEqual([]);
    // The 10M-block cloud window config intentionally starts V1/V2 after deployment (only V3 <= deploy block).
    const window10mIssues = validateLaunchSourceConfig(sources, window10mConfig, window10mHandlers);
    expect(window10mIssues.filter((i) => i.code !== 'wrong_start')).toEqual([]);
    expect(window10mIssues.some((i) => i.sourceId === 'pons-v3')).toBe(false);
  });

  it('rejects a duplicated or unconfigured factory', () => {
    expect(validateLaunchSourceConfig([...sources, { ...sources[0]!, id: 'duplicate' }], config, handlers)
      .some((i) => i.code === 'duplicate_factory')).toBe(true);
    expect(validateLaunchSourceConfig([...sources, { ...sources[0]!, id: 'future', factory: '0x1111111111111111111111111111111111111111' }], config, handlers)
      .some((i) => i.code === 'missing_config')).toBe(true);
  });

  it('rejects a missing handler or configured factory', () => {
    expect(validateLaunchSourceConfig(sources, config.replace(/0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB/, '0x2222222222222222222222222222222222222222'), handlers)
      .some((i) => i.code === 'missing_config')).toBe(true);
    expect(validateLaunchSourceConfig(sources, config, handlers.replaceAll('PonsV2Factory', 'RemovedV2Factory'))
      .some((i) => i.code === 'missing_handler')).toBe(true);
    expect(validateLaunchSourceConfig([{ ...sources[0]!, launchEventSignature: sources[2]!.launchEventSignature },
      ...sources.slice(1)], config, handlers).some((i) => i.code === 'wrong_topic')).toBe(true);
  });
});
