/**
 * Melbet: direct timeout probe 3 s / 8 s / 32 s and one proxy attempt.
 *
 * The source reads MELBET_DIRECT_TIMEOUT_MS, but the current code clamps it to
 * at least 15 000 ms. This script therefore tests the raw direct route with
 * explicit 3 s / 8 s / 32 s budgets (one request each) and documents the clamp
 * from the source. The proxy attempt uses the shared local HTTP proxy if a
 * Melbet-specific one is not configured; it is one request with an 8 s budget.
 *
 * Run:
 *   npx tsx tools/bench/melbet-transport.mts
 */
import { readFileSync, statSync } from 'node:fs';
import { get as httpsGet } from 'node:https';
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, nowIso, printResult, round } from './lib.mts';

loadLocalProxies();

const URL =
  'https://melbet.com/cyber-api/mainfeedline/web/cyber/v3/leftmenu/real?fcountry=1&gr=2258&lng=en&ref=8';
const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://melbet.com',
  referer: 'https://melbet.com/',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};

interface DirectResult {
  timeoutMs: number;
  status: number | null;
  ttfbMs: number | null;
  totalMs: number;
  bytes: number;
  error: string | null;
}

function directRequest(timeoutMs: number): Promise<DirectResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    let headersAt: number | null = null;
    let bytes = 0;
    let settled = false;
    const finish = (result: Omit<DirectResult, 'timeoutMs' | 'totalMs'> & { totalMs?: number }) => {
      if (settled) return;
      settled = true;
      resolve({
        timeoutMs,
        status: result.status,
        ttfbMs: result.ttfbMs,
        totalMs: result.totalMs ?? round(performance.now() - started),
        bytes: result.bytes,
        error: result.error,
      });
    };
    const request = httpsGet(
      URL,
      { headers: HEADERS, timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) },
      (response) => {
        headersAt = performance.now();
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        response.on('end', () => {
          finish({
            status: response.statusCode ?? null,
            ttfbMs: headersAt === null ? null : round(headersAt - started),
            bytes,
            error: null,
          });
        });
        response.on('error', (error) => {
          finish({
            status: response.statusCode ?? null,
            ttfbMs: headersAt === null ? null : round(headersAt - started),
            bytes,
            error: error.message,
          });
        });
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error(`timeout after ${timeoutMs}ms`));
    });
    request.on('error', (error) => {
      finish({ status: null, ttfbMs: null, bytes, error: error.message });
    });
  });
}

function latestMelbetLog(): unknown {
  try {
    const path = 'C:/Project756/logs/backend.log';
    const size = statSync(path).size;
    const length = Math.min(size, 4 * 1024 * 1024);
    const buffer = readFileSync(path);
    const tail = buffer.subarray(Math.max(0, buffer.length - length)).toString('utf8');
    const matches = [...tail.matchAll(/"ts":"([^"]+)".*?"message":"melbet: ([^"]+)".*?"error":"([^"]*)"/g)];
    const last = matches.at(-1);
    return last ? { ts: last[1], message: `melbet: ${last[2]}`, error: last[3] } : null;
  } catch {
    return null;
  }
}

function sourceConstraint(): unknown {
  try {
    const text = readFileSync('C:/Project756/packages/backend/src/sources/melbet.ts', 'utf8');
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => line.includes('DIRECT_REQUEST_TIMEOUT_MS'));
    const block = lines.slice(start, start + 3).join(' ');
    return {
      lines: lines.slice(start, start + 3),
      clampsToMinMs: /Math\.max\(\s*15_000/.test(block),
      envName: 'MELBET_DIRECT_TIMEOUT_MS',
    };
  } catch {
    return null;
  }
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  url: URL,
  method: 'raw node:https direct with 3/8/32 s budgets + one proxy GET',
  directTimeoutEnv: sourceConstraint(),
  latestProductionLog: latestMelbetLog(),
  direct: [],
  proxy: null,
};

try {
  for (const timeoutMs of [3_000, 8_000, 32_000]) {
    results.direct = [...(results.direct as DirectResult[]), await directRequest(timeoutMs)];
  }

  const localProxy =
    (process.env.SOURCE_PROXY_MELBET ?? '').trim() ||
    (process.env.SOURCE_PROXY_KALSHI ?? '').trim() ||
    (process.env.SOURCE_PROXY_BCGAME ?? '').trim();
  if (!localProxy) {
    results.proxy = { status: 'NO-GO', reason: 'no HTTP proxy configured in the environment' };
  } else {
    // Deliberately apply the local shared proxy to Melbet for this one request.
    process.env.SOURCE_PROXY_MELBET = localProxy;
    const { timedFetch } = await import('./lib.mts');
    try {
      const started = Date.now();
      const response = await timedFetch(
        URL,
        { headers: HEADERS, signal: AbortSignal.timeout(8_000) },
        'melbet',
      );
      results.proxy = {
        status: response.status,
        ttfbMs: response.ttfbMs,
        totalMs: response.totalMs,
        wallMs: Date.now() - started,
        bytes: response.bytes,
        contentEncoding: response.contentEncoding,
        error: null,
        proxyName: (process.env.SOURCE_PROXY_MELBET ?? '').replace(/\/\/[^/@]*@/, '//***@'),
        route: 'shared local HTTP proxy',
      };
    } catch (error) {
      results.proxy = {
        status: null,
        error: error instanceof Error ? error.message : String(error),
        timeoutMs: 8_000,
        proxyName: localProxy.replace(/\/\/[^/@]*@/, '//***@'),
        route: 'shared local HTTP proxy',
      };
    }
  }
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('melbet-transport', results);
