/**
 * Structured logging and metrics.
 *
 * The spec requires that data-fetch time, source-update time and computation
 * time are kept distinct, so each helper below is explicit about which clock
 * it is reporting.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.LOG_LEVEL as LogLevel) ?? 'info'] ?? LEVELS.info;

function emit(level: LogLevel, scope: string, message: string, extra?: unknown): void {
  if (LEVELS[level] < threshold) return;
  const line = {
    ts: new Date().toISOString(),
    level,
    scope,
    message,
    ...(extra !== undefined ? { extra } : {}),
  };
  const text = JSON.stringify(line);
  if (level === 'error') console.error(text);
  else if (level === 'warn') console.warn(text);
  else console.log(text);
}

export const log = {
  debug: (scope: string, message: string, extra?: unknown) => emit('debug', scope, message, extra),
  info: (scope: string, message: string, extra?: unknown) => emit('info', scope, message, extra),
  warn: (scope: string, message: string, extra?: unknown) => emit('warn', scope, message, extra),
  error: (scope: string, message: string, extra?: unknown) => emit('error', scope, message, extra),
};

/** Counters exposed by /api/stats. */
export interface Counters {
  quotesFetched: number;
  quotesNormalized: number;
  quotesRejected: number;
  eventsMatched: number;
  marketsCompared: number;
  unsupportedMarkets: number;
  opportunitiesFound: number;
  staleQuotes: number;
  sourceErrors: number;
  runs: number;
}

const counters: Counters = {
  quotesFetched: 0,
  quotesNormalized: 0,
  quotesRejected: 0,
  eventsMatched: 0,
  marketsCompared: 0,
  unsupportedMarkets: 0,
  opportunitiesFound: 0,
  staleQuotes: 0,
  sourceErrors: 0,
  runs: 0,
};

export const metrics = {
  inc(key: keyof Counters, by = 1): void {
    counters[key] += by;
  },
  snapshot(): Readonly<Counters> {
    return { ...counters };
  },
  reset(): void {
    for (const key of Object.keys(counters) as Array<keyof Counters>) counters[key] = 0;
  },
};