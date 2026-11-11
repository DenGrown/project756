import { Agent, ProxyAgent } from 'undici';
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

/*
 * Keep-alive. undici's defaults close an idle socket after ~4 s, but most
 * sources here poll once every 12-60 s: every cycle paid a fresh DNS + TCP +
 * TLS handshake, and through a proxy that is three round trips before the
 * first byte. A 2-minute idle window (10-minute cap) lets the next poll reuse
 * the socket. It is deliberately not "forever": servers, CDNs and proxies
 * close idle connections on their own schedule, and holding dead sockets only
 * produces stale-connection errors. undici reconnects automatically when a
 * peer has closed, so a bounded keep-alive is both faster and safer.
 */
const KEEPALIVE_MS = Math.max(
  5_000,
  Number(process.env.HTTP_KEEPALIVE_MS ?? 120_000),
);
const KEEPALIVE_MAX_MS = Math.max(
  KEEPALIVE_MS,
  Number(process.env.HTTP_KEEPALIVE_MAX_MS ?? 600_000),
);
const MAX_CONNECTIONS = Math.max(
  1,
  Number(process.env.HTTP_MAX_CONNECTIONS ?? 12),
);

const directDispatcher = new Agent({
  keepAliveTimeout: KEEPALIVE_MS,
  keepAliveMaxTimeout: KEEPALIVE_MAX_MS,
  connections: MAX_CONNECTIONS,
  pipelining: 1,
});

/**
 * undici's `ProxyAgent` is created once per proxy URL: it owns a connection
 * pool, so rebuilding it per request would defeat keep-alive.
 */
const proxyDispatchers = new Map<string, ProxyAgent>();

/** Hide `user:pass@` before a proxy URL reaches a log or a health message. */
export function redactProxyUrl(proxyUrl: string): string {
  return proxyUrl.replace(/\/\/[^/@]*@/, '//***@');
}

function dispatcherForProxy(proxyUrl: string): ProxyAgent {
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
  const dispatcher = new ProxyAgent({
    uri: proxyUrl,
    keepAliveTimeout: KEEPALIVE_MS,
    keepAliveMaxTimeout: KEEPALIVE_MAX_MS,
    connections: MAX_CONNECTIONS,
    pipelining: 1,
  });
  proxyDispatchers.set(proxyUrl, dispatcher);
  return dispatcher;
}

/**
 * `fetch` with optional per-venue proxy routing. Node's built-in fetch accepts
 * an undici dispatcher; TypeScript's DOM `RequestInit` does not declare it, so
 * the option is attached through a cast. The direct Agent is passed explicitly
 * too, so its keep-alive policy is ours rather than Node's 4-second default.
 */
export async function fetchWithProxy(
  url: string | URL,
  init: RequestInit = {},
  sourceId?: string,
): Promise<Response> {
  const proxyUrl = proxyUrlFor(url, sourceId);
  const dispatcher = proxyUrl ? dispatcherForProxy(proxyUrl) : directDispatcher;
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
