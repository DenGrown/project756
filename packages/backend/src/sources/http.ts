import { config } from '../config.js';

/**
 * Venue hosts that can be reached through an HTTP/HTTPS proxy. A venue-specific
 * variable wins over the shared `HTTP_PROXY_URL`, so a single machine can route
 * only the blocked APIs through a tunnel without touching the browser books.
 */
const PROXY_ENV_BY_HOST: ReadonlyArray<readonly [string, string]> = [
  ['kalshi.com', 'KALSHI_PROXY_URL'],
  ['polymarket.com', 'POLYMARKET_PROXY_URL'],
];

function nonEmpty(value: string | undefined): string | null {
  return value !== undefined && value.trim() !== '' ? value.trim() : null;
}

/** Proxy URL configured for this target, or null to go direct. */
export function proxyUrlFor(targetUrl: string): string | null {
  let host: string;
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const [suffix, envVar] of PROXY_ENV_BY_HOST) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return nonEmpty(process.env[envVar]) ?? nonEmpty(process.env.HTTP_PROXY_URL);
    }
  }
  return null;
}

/**
 * undici's `ProxyAgent` is created once per proxy URL: it owns a connection
 * pool, so rebuilding it per request would defeat keep-alive.
 */
const proxyDispatchers = new Map<string, unknown>();

async function dispatcherForProxy(proxyUrl: string): Promise<unknown | null> {
  const cached = proxyDispatchers.get(proxyUrl);
  if (cached) return cached;
  try {
    const { ProxyAgent } = await import('undici');
    const dispatcher = new ProxyAgent(proxyUrl);
    proxyDispatchers.set(proxyUrl, dispatcher);
    return dispatcher;
  } catch {
    // No undici (or an invalid proxy URL): fall back to a direct request so the
    // source keeps working instead of failing outright.
    return null;
  }
}

/**
 * `fetch` with optional per-venue proxy routing. Node's built-in fetch accepts
 * an undici dispatcher; TypeScript's DOM `RequestInit` does not declare it, so
 * the option is attached through a cast.
 */
export async function fetchWithProxy(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const proxyUrl = proxyUrlFor(url);
  if (!proxyUrl) return fetch(url, init);
  const dispatcher = await dispatcherForProxy(proxyUrl);
  if (!dispatcher) return fetch(url, init);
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
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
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
    });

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
