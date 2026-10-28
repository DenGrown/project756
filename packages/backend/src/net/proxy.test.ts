import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isHttpProxyUrl,
  playwrightProxy,
  resolveBrowserProxy,
  resolveHttpProxy,
  sourceProxyEnvName,
  sourceProxyUrl,
} from './proxy.js';

const KEYS = [
  'SOURCE_PROXY_KALSHI',
  'SOURCE_PROXY_CSGOPOSITIVE',
  'KALSHI_PROXY_URL',
  'POLYMARKET_PROXY_URL',
  'HTTP_PROXY_URL',
  'SCRAPE_PROXY_CSGOPOSITIVE',
  'SCRAPE_PROXY_URL',
  'BROWSER_PROXY_URL',
] as const;

let saved: Map<string, string | undefined>;

beforeEach(() => {
  saved = new Map(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('sourceProxyEnvName', () => {
  it('upper-cases the id and keeps it readable', () => {
    expect(sourceProxyEnvName('kalshi')).toBe('SOURCE_PROXY_KALSHI');
    expect(sourceProxyEnvName('csgopositive')).toBe('SOURCE_PROXY_CSGOPOSITIVE');
    expect(sourceProxyEnvName('bc-game')).toBe('SOURCE_PROXY_BC_GAME');
  });
});

describe('sourceProxyUrl', () => {
  it('ignores blank values', () => {
    process.env.SOURCE_PROXY_KALSHI = '   ';
    expect(sourceProxyUrl('kalshi')).toBeNull();
  });

  it('returns null without a source id', () => {
    process.env.HTTP_PROXY_URL = 'http://shared:1';
    expect(sourceProxyUrl(undefined)).toBeNull();
  });
});

describe('resolveHttpProxy', () => {
  it('prefers the per-source variable', () => {
    process.env.SOURCE_PROXY_KALSHI = 'http://source:1111';
    process.env.KALSHI_PROXY_URL = 'http://legacy:2222';
    process.env.HTTP_PROXY_URL = 'http://shared:3333';
    expect(resolveHttpProxy('https://api.elections.kalshi.com', 'kalshi')).toBe(
      'http://source:1111',
    );
  });

  it('falls back to the legacy host variable', () => {
    process.env.KALSHI_PROXY_URL = 'http://legacy:2222';
    process.env.HTTP_PROXY_URL = 'http://shared:3333';
    expect(resolveHttpProxy('https://api.elections.kalshi.com', 'kalshi')).toBe(
      'http://legacy:2222',
    );
  });

  it('matches the legacy variable by host suffix', () => {
    process.env.POLYMARKET_PROXY_URL = 'http://poly:4444';
    expect(resolveHttpProxy('https://clob.polymarket.com', 'polymarket')).toBe(
      'http://poly:4444',
    );
  });

  it('uses HTTP_PROXY_URL as the shared fallback', () => {
    process.env.HTTP_PROXY_URL = 'http://shared:3333';
    expect(resolveHttpProxy('https://example.com', 'anything')).toBe('http://shared:3333');
  });

  it('does not leak one source proxy into another source', () => {
    process.env.SOURCE_PROXY_KALSHI = 'http://kalshi:1111';
    expect(resolveHttpProxy('https://example.com', 'shuffle')).toBeNull();
  });

  it('returns null when nothing is configured', () => {
    expect(resolveHttpProxy('https://example.com', 'shuffle')).toBeNull();
  });
});

describe('resolveBrowserProxy', () => {
  it('prefers the per-source variable', () => {
    process.env.SOURCE_PROXY_CSGOPOSITIVE = 'http://source:1111';
    process.env.SCRAPE_PROXY_CSGOPOSITIVE = 'http://legacy:2222';
    expect(resolveBrowserProxy('csgopositive', 'csgopositive')).toBe('http://source:1111');
  });

  it('keeps the legacy per-venue name working', () => {
    process.env.SCRAPE_PROXY_CSGOPOSITIVE = 'http://legacy:2222';
    expect(resolveBrowserProxy('csgopositive', 'csgopositive')).toBe('http://legacy:2222');
  });

  it('falls back to the shared browser proxies', () => {
    process.env.SCRAPE_PROXY_URL = 'http://scrape:3333';
    expect(resolveBrowserProxy('winline', 'winline')).toBe('http://scrape:3333');

    delete process.env.SCRAPE_PROXY_URL;
    process.env.BROWSER_PROXY_URL = 'http://browser:4444';
    expect(resolveBrowserProxy('winline', 'winline')).toBe('http://browser:4444');
  });
});

describe('playwrightProxy', () => {
  it('moves credentials out of the server URL', () => {
    expect(playwrightProxy('http://user:pass@10.0.0.5:8080')).toEqual({
      server: 'http://10.0.0.5:8080',
      username: 'user',
      password: 'pass',
    });
  });

  it('decodes percent-encoded credentials', () => {
    expect(playwrightProxy('http://u%40ser:p%3Ass@host:3128')).toEqual({
      server: 'http://host:3128',
      username: 'u@ser',
      password: 'p:ss',
    });
  });

  it('keeps a credential-free URL as the server', () => {
    expect(playwrightProxy('http://host:3128')).toEqual({ server: 'http://host:3128' });
  });

  it('normalizes socks5h to socks5', () => {
    expect(playwrightProxy('socks5h://host:1080')).toEqual({ server: 'socks5://host:1080' });
  });

  it('returns undefined for an empty value', () => {
    expect(playwrightProxy('  ')).toBeUndefined();
    expect(playwrightProxy(null)).toBeUndefined();
  });
});

describe('isHttpProxyUrl', () => {
  it('accepts HTTP and HTTPS proxies only', () => {
    expect(isHttpProxyUrl('http://host:1')).toBe(true);
    expect(isHttpProxyUrl('https://host:1')).toBe(true);
    expect(isHttpProxyUrl('socks5://host:1')).toBe(false);
    expect(isHttpProxyUrl('not a url')).toBe(false);
  });
});
