import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import {
  ASSET_BLOCKING_ENV,
  assetBlockingEnabled,
  assetBlockingLaunchArgs,
  installAssetBlocking,
  parseAssetBlockingFlag,
} from './asset-blocking.js';

describe('per-source asset blocking flags', () => {
  it('accepts only explicit truthy values', () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off', 'banana']) {
      expect(parseAssetBlockingFlag(value)).toBe(false);
    }
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on', ' true ']) {
      expect(parseAssetBlockingFlag(value)).toBe(true);
    }
  });

  it('reads each adapter flag independently', () => {
    expect(ASSET_BLOCKING_ENV.winline).toBe('SCRAPE_BLOCK_ASSETS_WINLINE');
    expect(assetBlockingEnabled('winline', {})).toBe(false);
    expect(assetBlockingEnabled('winline', { SCRAPE_BLOCK_ASSETS_WINLINE: 'true' })).toBe(true);
  });

  it('does not inherit the global BetBy switch', () => {
    const env = { SCRAPE_BLOCK_ASSETS: 'true' };
    expect(assetBlockingEnabled('winline', env)).toBe(false);
  });

  it('adds the image launch flag only when enabled', () => {
    const base = ['--no-sandbox'];
    expect(assetBlockingLaunchArgs(false, base)).toBe(base);
    expect(assetBlockingLaunchArgs(true, base)).toEqual([
      '--no-sandbox',
      '--blink-settings=imagesEnabled=false',
    ]);
    expect(base).toEqual(['--no-sandbox']);
  });
});

describe('installAssetBlocking', () => {
  it('aborts images, media and fonts but lets the engine load', async () => {
    let handler: ((route: unknown) => unknown) | null = null;
    const page = {
      route: async (_pattern: string, fn: (route: unknown) => unknown) => {
        handler = fn;
      },
    } as unknown as Page;
    await installAssetBlocking(page, true);
    expect(handler).not.toBeNull();

    const calls: string[] = [];
    const route = (type: string) => ({
      request: () => ({ resourceType: () => type }),
      abort: async () => { calls.push(`abort:${type}`); },
      continue: async () => { calls.push(`continue:${type}`); },
    });
    for (const type of ['image', 'media', 'font', 'document', 'script', 'xhr', 'fetch']) {
      handler!(route(type));
    }
    expect(calls).toEqual([
      'abort:image',
      'abort:media',
      'abort:font',
      'continue:document',
      'continue:script',
      'continue:xhr',
      'continue:fetch',
    ]);
  });

  it('installs no route when disabled', async () => {
    let routed = false;
    const page = {
      route: async () => { routed = true; },
    } as unknown as Page;
    await installAssetBlocking(page, false);
    expect(routed).toBe(false);
  });
});
