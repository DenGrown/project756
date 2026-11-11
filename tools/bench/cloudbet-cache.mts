/**
 * Cloudbet public CDN cache probe.
 *
 * Two GETs of the exact live esports URL the adapter uses, 1.5 s apart, recording
 * Age / cf-cache-status / cache-control / bytes / latency. The private
 * /sports-api/v6 route is not called without an API key; the script reports
 * whether a key exists in the process environment or in .env.local.cmd.
 *
 * Run:
 *   npx tsx tools/bench/cloudbet-cache.mts
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const { cloudbetLiveUrl } = await import('../../packages/backend/src/sources/cloudbet-live.ts');
const { HEADERS } = await import('../../packages/backend/src/sources/cloudbet.ts');

const LIVE_HEADERS = {
  ...HEADERS,
  referer: 'https://www.cloudbet.com/en/esports/live',
};

const keyNames = [
  'CLOUDBET_API_KEY',
  'CLOUDBET_KEY',
  'CLOUDBET_AFFILIATE_KEY',
  'CLOUDBET_TRADING_KEY',
];
const presentInProcess = keyNames.filter((name) => (process.env[name] ?? '').trim() !== '');

let presentInLocalFile: string[] = [];
const localFile = join('C:/Project756', '.env.local.cmd');
if (existsSync(localFile)) {
  const text = readFileSync(localFile, 'utf8');
  presentInLocalFile = keyNames.filter((name) => new RegExp(`set\\s+"${name}=[^"]+"`, 'i').test(text));
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'two public live GETs 1.5 s apart; private route gated on key availability',
  privateRoute: {
    status: presentInProcess.length === 0 && presentInLocalFile.length === 0 ? 'NO-GO' : 'key-present',
    keyNamesChecked: keyNames,
    presentInProcess,
    presentInLocalFile,
    reason:
      presentInProcess.length === 0 && presentInLocalFile.length === 0
        ? 'No Cloudbet API key in process environment or .env.local.cmd; private /sports-api/v6 was not called and no private measurements are claimed.'
        : 'A key variable is present; this benchmark does not print or test it.',
  },
};

try {
  const url = cloudbetLiveUrl();
  results.url = url;
  const samples: unknown[] = [];
  for (let index = 0; index < 2; index += 1) {
    const started = Date.now();
    const response = await timedFetch(
      url,
      { headers: LIVE_HEADERS, signal: AbortSignal.timeout(20_000) },
      'cloudbet',
    );
    const wallMs = Date.now() - started;
    let events: number | null = null;
    try {
      const json = response.text ? (JSON.parse(response.text) as Record<string, unknown>) : null;
      if (json && Array.isArray(json.events)) events = json.events.length;
    } catch {
      events = null;
    }
    samples.push({
      index,
      status: response.status,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      wallMs,
      bytes: response.bytes,
      contentEncoding: response.contentEncoding,
      contentLength: response.contentLength,
      events,
      headers: response.headers,
      cacheAgeSeconds: response.headers.age === null ? null : Number(response.headers.age),
    });
    if (index === 0) await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  results.samples = samples;
  const ages = samples
    .map((sample) => (sample as { cacheAgeSeconds: number | null }).cacheAgeSeconds)
    .filter((value): value is number => value !== null);
  results.summary = {
    samples: samples.length,
    bytes: samples.map((sample) => (sample as { bytes: number }).bytes),
    totalMs: samples.map((sample) => (sample as { totalMs: number }).totalMs),
    cacheAgeSeconds: ages,
    ageDeltaSeconds: ages.length === 2 ? round(ages[1]! - ages[0]!, 1) : null,
    cfCacheStatus: samples.map(
      (sample) => (sample as { headers: Record<string, string | null> }).headers['cf-cache-status'],
    ),
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('cloudbet-cache', results);
