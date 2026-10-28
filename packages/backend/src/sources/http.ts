import { config } from '../config.js';
import { isHttpProxyUrl, resolveHttpProxy } from '../net/proxy.js';

/**
 * Proxy URL configured for this target, or null to go direct. `sourceId` is the
 * adapter id (`kalshi`, `shuffle`, ...) and enables `SOURCE_PROXY_<SOURCE>`;
 * without it only the legacy per-host variables and the shared
 * `HTTP_PROXY_URL` apply.
 */
export function proxyUrlFor(targetUrl: string | URL, sourceId?: string): string | null {
  return resolveHttpProxy(targetUrl, sourceId);
}

/**
 * undici's `ProxyAgent` is created once per proxy URL: it owns a connection
 * pool, so rebuilding it per request would defeat keep-alive.
 */
const proxyDispatchers = new Map<string, unknown>();

/** Hide `user:pass@` before a proxy URL reaches a log or a health message. */
export function redactProxyUrl(proxyUrl: string): string {
  return proxyUrl.replace(/\/\/[^/@]*@/, '//***@');
}

async function dispatcherForProxy(proxyUrl: string): Promise<unknown> {
  const cached = proxyDispatchers.get(proxyUrl);
  if (cached) return cached;
  if (!isHttpProxyUrl(proxyUrl)) {
    /*
     * undici speaks HTTP/HTTPS proxies only. Falling back to a direct request
     * would silently leak the traffic out of the blocked IP, so fail loudly and
     * let source health show the real cause.
     */
    throw new Error(
      `Proxy ${redactProxyUrl(proxyUrl)} is not HTTP/HTTPS; ` +
        'SOCKS proxies work for browser sources only.',
    );
  }
  const { ProxyAgent } = await import('undici');
  const dispatcher = new ProxyAgent(proxyUrl);
  proxyDispatchers.set(proxyUrl, dispatcher);
  return dispatcher;
}

/**
 * `fetch` with optional per-venue proxy routing. Node's built-in fetch accepts
 * an undici dispatcher; TypeScript's DOM `RequestInit` does not declare it, so
 * the option is attached through a cast.
 */
export async function fetchWithProxy(
  url: string | URL,
  init: RequestInit = {},
  sourceId?: string,
): Promise<Response> {
  const proxyUrl = proxyUrlFor(url, sourceId);
  if (!proxyUrl) return fetch(url, init);
  const dispatcher = await dispatcherForProxy(proxyUrl);
  return fetch(url, { ...init, dispatcher } as RequestInit);
}

/**
 * Small shared HTTP helper with timeouts, a descriptive user agent and JSON
 * parsing. All venue calls funnel through here so that rate limiting and
 * error shaping stay consistent.
 */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly url: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export async function fetchJson<T>(
  url: string,
  opts: {
    timeoutMs?: number;
    headers?: Record<string, string>;
    /** Adapter id, so `SOURCE_PROXY_<SOURCE>` applies. */
    source?: string;
  } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? config.scheduler.pollTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchWithProxy(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'user-agent': config.http.userAgent,
        ...opts.headers,
      },
    }, opts.source);

    if (!res.ok) {
      const retryAfter = res.headers.get('retry-after');
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const retryAfterMs = Number.isFinite(seconds)
        ? Math.max(0, seconds * 1000)
        : retryAfter && Number.isFinite(Date.parse(retryAfter))
          ? Math.max(0, Date.parse(retryAfter) - Date.now())
          : null;
      throw new HttpError(
        `HTTP ${res.status} ${res.statusText}`,
        res.status,
        url,
        retryAfterMs,
      );
    }

    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new HttpError(`Request timed out after ${timeoutMs}ms`, null, url);
    }
    throw new HttpError(
      err instanceof Error ? err.message : 'Unknown network error',
      null,
      url,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Sleep helper used to stay polite between paginated calls. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
