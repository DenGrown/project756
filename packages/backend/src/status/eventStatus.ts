/**
 * Canonical event status vocabulary.
 *
 * Phase 1 only stores and validates status. It deliberately does NOT feed the
 * matcher, `eligibleSportQuote`, the engine or the public `isLive` flag yet:
 * live semantics stay exactly as they were until the registry has been checked
 * against real provider data.
 */

export const CANONICAL_EVENT_KINDS = [
  'match',
  'outright',
  'future',
  'unknown',
] as const;

export type CanonicalEventKind = (typeof CANONICAL_EVENT_KINDS)[number];

export const CANONICAL_EVENT_STATUSES = [
  'scheduled',
  'running',
  'paused',
  'finished',
  'canceled',
  'postponed',
] as const;

export type CanonicalEventStatus = (typeof CANONICAL_EVENT_STATUSES)[number];

export interface CanonicalEventRecord {
  id: string;
  sport: string;
  kind: CanonicalEventKind;
  title: string;
  league: string | null;
  scheduledStartAt: string | null;
  status: CanonicalEventStatus;
  statusSource: string | null;
  statusUpdatedAt: string | null;
  statusDetail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalEventInput {
  id: string;
  sport: string;
  kind?: CanonicalEventKind;
  title: string;
  league?: string | null;
  scheduledStartAt?: string | null;
  status?: CanonicalEventStatus;
  statusSource?: string | null;
  statusUpdatedAt?: string | null;
  statusDetail?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface CanonicalEventStatusInput {
  status: CanonicalEventStatus;
  statusSource: string;
  statusUpdatedAt?: string | null;
  statusDetail?: string | null;
}

export interface CanonicalEventRefInput {
  canonicalEventId: string;
  provider: string;
  externalEventId: string;
  externalMarketId?: string | null;
  createdAt?: string;
}

export interface CanonicalEventRefRecord {
  canonicalEventId: string;
  provider: string;
  externalEventId: string;
  externalMarketId: string | null;
  createdAt: string;
}

export class EventStatusValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventStatusValidationError';
  }
}

/**
 * Sources that are not an independent provider observation. A running event
 * from one of these is a scheduling hint, never proof that a match is live.
 */
const NON_PROVIDER_STATUS_SOURCES = new Set([
  'demo',
  'estimated',
  'inferred',
  'manual',
  'operator',
  'schedule',
  'scheduler',
  'unknown',
]);

export function isCanonicalEventKind(value: unknown): value is CanonicalEventKind {
  return typeof value === 'string' &&
    (CANONICAL_EVENT_KINDS as readonly string[]).includes(value);
}

export function isCanonicalEventStatus(value: unknown): value is CanonicalEventStatus {
  return typeof value === 'string' &&
    (CANONICAL_EVENT_STATUSES as readonly string[]).includes(value);
}

function requiredText(value: unknown, field: string, maxLength = 512): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EventStatusValidationError(`${field} is required`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new EventStatusValidationError(`${field} is too long`);
  }
  return text;
}

function optionalText(value: unknown, field: string, maxLength = 2000): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new EventStatusValidationError(`${field} must be a string or null`);
  }
  const text = value.trim();
  if (!text) return null;
  if (text.length > maxLength) {
    throw new EventStatusValidationError(`${field} is too long`);
  }
  return text;
}

/**
 * Parse any timestamp the caller supplies and return canonical UTC ISO text.
 * Offsets are accepted on input, but storage is always `...Z` so the API can
 * never expose a local-time string.
 */
export function toUtcIso(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date
    ? value.getTime()
    : typeof value === 'string'
      ? Date.parse(value)
      : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new EventStatusValidationError(`${field} must be a valid timestamp`);
  }
  return new Date(ms).toISOString();
}

export function normalizeStatusSource(value: unknown): string | null {
  const text = optionalText(value, 'status_source', 200);
  return text ? text.toLowerCase() : null;
}

/** True for a real provider id, false for clock/manual/demo provenance. */
export function isProviderSourcedStatus(source: string | null | undefined): boolean {
  if (typeof source !== 'string') return false;
  const normalized = source.trim().toLowerCase();
  if (!normalized) return false;
  if (NON_PROVIDER_STATUS_SOURCES.has(normalized)) return false;
  // Allow explicit namespaced provenance, e.g. "provider:pandascore".
  const bare = normalized.startsWith('provider:')
    ? normalized.slice('provider:'.length)
    : normalized;
  return bare !== '' && !NON_PROVIDER_STATUS_SOURCES.has(bare);
}

/** Provider id used to check whether its status source is currently connected. */
export function providerIdFromStatusSource(source: string | null | undefined): string | null {
  if (!isProviderSourcedStatus(source)) return null;
  const normalized = source!.trim().toLowerCase();
  const bare = normalized.startsWith('provider:')
    ? normalized.slice('provider:'.length)
    : normalized;
  return bare.split(':')[0] ?? null;
}

/**
 * The single live predicate used by the status API.
 *
 * A future fixture cannot be live, an outright/future market is never a live
 * match, and a running label only counts when an independent provider supplied
 * it. A delayed match (start in the past) is live exactly because the provider
 * says it is running.
 */
export function isCanonicalEventLive(
  event: Pick<CanonicalEventRecord, 'kind' | 'status' | 'statusSource' | 'scheduledStartAt'>,
  now: Date,
): boolean {
  if (event.kind !== 'match') return false;
  if (event.status !== 'running') return false;
  if (!isProviderSourcedStatus(event.statusSource)) return false;

  if (event.scheduledStartAt) {
    const startMs = Date.parse(event.scheduledStartAt);
    if (Number.isFinite(startMs) && startMs > now.getTime()) return false;
  }
  return true;
}

export interface ValidatedCanonicalEvent {
  id: string;
  sport: string;
  kind: CanonicalEventKind;
  title: string;
  league: string | null;
  scheduledStartAt: string | null;
  status: CanonicalEventStatus;
  statusSource: string | null;
  statusUpdatedAt: string | null;
  statusDetail: string | null;
  createdAt: string;
  updatedAt: string;
  /** Whether the caller explicitly supplied a status (vs. the default). */
  statusProvided: boolean;
}

export function validateCanonicalEventInput(
  input: CanonicalEventInput,
  now: Date = new Date(),
): ValidatedCanonicalEvent {
  if (!input || typeof input !== 'object') {
    throw new EventStatusValidationError('canonical event input is required');
  }

  const id = requiredText(input.id, 'id', 200);
  const sport = requiredText(input.sport, 'sport', 100).toLowerCase();
  const title = requiredText(input.title, 'title', 1000);
  const kind = input.kind ?? 'unknown';
  if (!isCanonicalEventKind(kind)) {
    throw new EventStatusValidationError(`Invalid canonical event kind: ${String(kind)}`);
  }

  const statusProvided = input.status !== undefined;
  const status = input.status ?? 'scheduled';
  if (!isCanonicalEventStatus(status)) {
    throw new EventStatusValidationError(`Invalid canonical event status: ${String(status)}`);
  }

  const statusSource = normalizeStatusSource(input.statusSource);
  if (statusProvided && status !== 'scheduled' && !statusSource) {
    throw new EventStatusValidationError(
      `status_source is required when status is "${status}"`,
    );
  }

  const statusUpdatedAt = toUtcIso(input.statusUpdatedAt, 'status_updated_at') ??
    (statusProvided ? now.toISOString() : null);
  const createdAt = toUtcIso(input.createdAt, 'created_at') ?? now.toISOString();
  const updatedAt = toUtcIso(input.updatedAt, 'updated_at') ?? now.toISOString();

  return {
    id,
    sport,
    kind,
    title,
    league: optionalText(input.league, 'league', 500),
    scheduledStartAt: toUtcIso(input.scheduledStartAt, 'scheduled_start_at'),
    status,
    statusSource,
    statusUpdatedAt,
    statusDetail: optionalText(input.statusDetail, 'status_detail'),
    createdAt,
    updatedAt,
    statusProvided,
  };
}

export function validateCanonicalEventStatusInput(
  input: CanonicalEventStatusInput,
  now: Date = new Date(),
): { status: CanonicalEventStatus; statusSource: string; statusUpdatedAt: string; statusDetail: string | null } {
  if (!input || typeof input !== 'object') {
    throw new EventStatusValidationError('status update is required');
  }
  if (!isCanonicalEventStatus(input.status)) {
    throw new EventStatusValidationError(`Invalid canonical event status: ${String(input.status)}`);
  }
  const statusSource = normalizeStatusSource(input.statusSource);
  if (!statusSource) {
    throw new EventStatusValidationError('status_source is required for a status update');
  }
  return {
    status: input.status,
    statusSource,
    statusUpdatedAt: toUtcIso(input.statusUpdatedAt, 'status_updated_at') ?? now.toISOString(),
    statusDetail: optionalText(input.statusDetail, 'status_detail'),
  };
}

export function validateCanonicalEventRefInput(
  input: CanonicalEventRefInput,
  now: Date = new Date(),
): CanonicalEventRefRecord {
  if (!input || typeof input !== 'object') {
    throw new EventStatusValidationError('canonical event ref input is required');
  }
  return {
    canonicalEventId: requiredText(input.canonicalEventId, 'canonical_event_id', 200),
    provider: requiredText(input.provider, 'provider', 100).toLowerCase(),
    externalEventId: requiredText(input.externalEventId, 'external_event_id', 500),
    externalMarketId: optionalText(input.externalMarketId, 'external_market_id', 500),
    createdAt: toUtcIso(input.createdAt, 'created_at') ?? now.toISOString(),
  };
}
