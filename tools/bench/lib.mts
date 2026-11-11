/**
 * Shared helpers for the read-only HTTP method benchmarks in tools/bench.
 *
 * Nothing here touches production state: requests are issued directly to the
 * public endpoints, results are written under the OS temp directory by default.
 *
 * Run any benchmark with:
 *   npx tsx tools/bench/<name>.mts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';

export const PROJECT_ROOT = 'C:/Project756';
export const OUT_DIR =
  process.env.BENCH_OUT_DIR ??
  join(process.env.TEMP ?? 'C:/Users/Den/AppData/Local/Temp', 'opencode', 'method-tests-http');

/**
 * Load only the per-source proxy settings from the untracked local env file
 * (never the Telegram/auth values, never printed). The file is a .cmd file:
 *   set "SOURCE_PROXY_KALSHI=http://user:pass@host:port"
 */
export function loadLocalProxies(): string[] {
  const path = join(PROJECT_ROOT, '.env.local.cmd');
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const loaded: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*set\s+"(SOURCE_PROXY_[A-Z0-9_]+)=([^"]*)"\s*$/i.exec(line);
    if (!match) continue;
    const [, name, value] = match;
    if (!value.trim()) continue;
    process.env[name] = value.trim();
    loaded.push(name);
  }
  return loaded;
}

export interface TimedResponse {
  url: string;
  status: number;
  ok: boolean;
  ttfbMs: number;
  totalMs: number;
  bytes: number;
  contentLength: string | null;
  contentEncoding: string | null;
  headers: Record<string, string | null>;
  text: string;
}

/** One HTTP GET with TTFB / total / bytes and the headers that matter here. */
export async function timedFetch(
  url: string,
  init: RequestInit = {},
  source?: string,
): Promise<TimedResponse> {
  const { fetchWithProxy } = await import('../../packages/backend/src/sources/http.ts');
  const started = performance.now();
  const response = await fetchWithProxy(url, init, source);
  const headersAt = performance.now();
  const buffer = await response.arrayBuffer();
  const bodyAt = performance.now();
  const text = new TextDecoder().decode(buffer);
  return {
    url,
    status: response.status,
    ok: response.ok,
    ttfbMs: round(headersAt - started),
    totalMs: round(bodyAt - started),
    bytes: buffer.byteLength,
    contentLength: response.headers.get('content-length'),
    contentEncoding: response.headers.get('content-encoding'),
    headers: {
      'cache-control': response.headers.get('cache-control'),
      age: response.headers.get('age'),
      'cf-cache-status': response.headers.get('cf-cache-status'),
      'x-cache': response.headers.get('x-cache'),
      'last-modified': response.headers.get('last-modified'),
      etag: response.headers.get('etag'),
      date: response.headers.get('date'),
      'content-type': response.headers.get('content-type'),
      server: response.headers.get('server'),
      vary: response.headers.get('vary'),
    },
    text,
  };
}

/** JSON response with the body discarded from the result object. */
export async function timedJson<T = unknown>(
  url: string,
  init: RequestInit = {},
  source?: string,
): Promise<Omit<TimedResponse, 'text'> & { json: T }> {
  const response = await timedFetch(url, init, source);
  const { text, ...rest } = response;
  return { ...rest, json: JSON.parse(text) as T };
}

export function round(value: number, digits = 1): number {
  return Number(value.toFixed(digits));
}

export function summary(values: number[]) {
  if (values.length === 0) return { n: 0, min: null, p50: null, max: null, avg: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return {
    n: values.length,
    min: round(sorted[0]!),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1]!),
    avg: round(values.reduce((sum, value) => sum + value, 0) / values.length),
  };
}

/** Strip secrets from any URL before it is written to a result file. */
export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

export function writeResult(name: string, value: unknown): string {
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, `${name}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8');
  return path;
}

export function printResult(name: string, value: unknown): void {
  const path = writeResult(name, value);
  console.log(JSON.stringify(value, null, 2));
  console.log(`\n[saved] ${path}`);
}

export function nowIso(): string {
  return new Date().toISOString();
}
