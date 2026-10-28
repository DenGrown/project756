/**
 * Per-source proxy routing.
 *
 * A venue that is blocked from the machine's own IP (geo block, Cloudflare,
 * IP reputation) can be pointed at its own tunnel without touching the code:
 *
 *   set "SOURCE_PROXY_STAKE=http://user:pass@10.0.0.5:8080"
 *
 * The same variable is honoured by the HTTP adapters and by the browser
 * adapters, so one setting covers a venue end to end. A shared
 * `HTTP_PROXY_URL` routes every HTTP source; `SCRAPE_PROXY_URL` /
 * `BROWSER_PROXY_URL` do the same for browser sources. Legacy per-venue names
 * (`KALSHI_PROXY_URL`, `POLYMARKET_PROXY_URL`, `SCRAPE_PROXY_<VENUE>`) keep
 * working.
 *
 * SOCKS proxies are supported by Chromium only. undici's `ProxyAgent` speaks
 * HTTP/HTTPS; an HTTP adapter pointed at a SOCKS URL fails with a clear message
 * instead of silently leaking the request out of the direct IP.
 */

/** Env var name for a source id (`csgopositive` -> `SOURCE_PROXY_CSGOPOSITIVE`). */
export function sourceProxyEnvName(sourceId: string): string {
  return `SOURCE_PROXY_${sourceId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')}`;
}

function nonEmpty(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Hosts whose proxy used to be configured by a dedicated variable. Kept as a
 * fallback so existing start scripts and deployments keep working; the new
 * `SOURCE_PROXY_<SOURCE>` always wins.
 */
const LEGACY_HOST_PROXIES: ReadonlyArray<readonly [string, string]> = [
  ['kalshi.com', 'KALSHI_PROXY_URL'],
  ['polymarket.com', 'POLYMARKET_PROXY_URL'],
];

/** Proxy explicitly configured for one source, or null. */
export function sourceProxyUrl(sourceId: string | undefined | null): string | null {
  if (!sourceId) return null;
  return nonEmpty(process.env[sourceProxyEnvName(sourceId)]);
}

/**
 * Proxy for an HTTP request, in precedence order:
 *
 *   1. `SOURCE_PROXY_<SOURCE>` (explicit; the source's own tunnel)
 *   2. legacy host-specific variable (`KALSHI_PROXY_URL`, ...)
 *   3. `HTTP_PROXY_URL` (every HTTP source)
 *
 * Returns null when the request should go direct.
 */
export function resolveHttpProxy(targetUrl: string | URL, sourceId?: string): string | null {
  const perSource = sourceProxyUrl(sourceId);
  if (perSource) return perSource;

  let host: string | null = null;
  try {
    host = new URL(targetUrl.toString()).hostname.toLowerCase();
  } catch {
    host = null;
  }
  if (host) {
    for (const [suffix, envVar] of LEGACY_HOST_PROXIES) {
      if (host === suffix || host.endsWith(`.${suffix}`)) {
        const legacy = nonEmpty(process.env[envVar]);
        if (legacy) return legacy;
      }
    }
  }

  return nonEmpty(process.env.HTTP_PROXY_URL);
}

/**
 * Proxy for a browser context, in precedence order:
 *
 *   1. `SOURCE_PROXY_<SOURCE>`
 *   2. `SCRAPE_PROXY_<VENUE>` (legacy per-venue name)
 *   3. `SCRAPE_PROXY_URL`
 *   4. `BROWSER_PROXY_URL`
 *
 * Unlike HTTP, Chromium understands SOCKS5, so a `socks5://` URL is valid here.
 */
export function resolveBrowserProxy(sourceId: string, venueKey?: string): string | null {
  const perSource = sourceProxyUrl(sourceId);
  if (perSource) return perSource;

  const venue = (venueKey ?? sourceId).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return (
    nonEmpty(process.env[`SCRAPE_PROXY_${venue}`]) ??
    nonEmpty(process.env.SCRAPE_PROXY_URL) ??
    nonEmpty(process.env.BROWSER_PROXY_URL)
  );
}

export interface PlaywrightProxySettings {
  server: string;
  username?: string;
  password?: string;
}

/**
 * Playwright wants `server` as `scheme://host:port` and the credentials in
 * separate fields; a `user:pass@` inside the URL is ignored. Parse it once here
 * so every browser venue gets authentication for free.
 */
export function playwrightProxy(
  raw: string | null | undefined,
): PlaywrightProxySettings | undefined {
  const value = nonEmpty(raw);
  if (!value) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // Not a URL. Hand it to Chromium untouched rather than dropping the proxy.
    return { server: value };
  }

  // Chromium uses `socks5://`; `socks5h://` is the same thing with remote DNS.
  const scheme = parsed.protocol === 'socks5h:' ? 'socks5:' : parsed.protocol;
  const server = `${scheme}//${parsed.host}`;
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);

  if (username === '') return { server };
  return { server, username, password };
}

/** True when undici can use this proxy URL directly. */
export function isHttpProxyUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
