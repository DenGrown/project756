import type { ArbitrageOpportunity } from '../domain/types.js';

/**
 * Fields that change on every engine tick even when the actual row did not.
 * The frame-level `seenAt` carries the check time, so these must not force a
 * full row into every delta.
 */
const VOLATILE_KEYS = new Set([
  'updatedAt',
  'lastSeenAt',
  'observedAt',
  'sourceUpdatedAt',
  'oldestLegAgeSeconds',
]);

/** FNV-1a 32-bit; fast enough for a few dozen rows per frame. */
export function hashRowContent(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function fingerprintOpportunity(opportunity: ArbitrageOpportunity): number {
  return hashRowContent(JSON.stringify(opportunity, (key, value) =>
    VOLATILE_KEYS.has(key) ? undefined : value));
}

export interface RowFingerprintState {
  fingerprint: number;
  row: ArbitrageOpportunity;
}

export interface RowDiff {
  upserts: ArbitrageOpportunity[];
  removes: string[];
  next: Map<string, RowFingerprintState>;
}

/**
 * Full-row replacement by stable id. Rows are immutable snapshots, so this is
 * safer than patching nested legs/sizeCheck objects.
 */
export function diffRows(
  previous: ReadonlyMap<string, RowFingerprintState>,
  rows: readonly ArbitrageOpportunity[],
): RowDiff {
  const next = new Map<string, RowFingerprintState>();
  const upserts: ArbitrageOpportunity[] = [];
  for (const row of rows) {
    const fingerprint = fingerprintOpportunity(row);
    next.set(row.id, { fingerprint, row });
    const old = previous.get(row.id);
    if (!old || old.fingerprint !== fingerprint) upserts.push(row);
  }
  const removes: string[] = [];
  for (const id of previous.keys()) {
    if (!next.has(id)) removes.push(id);
  }
  return { upserts, removes, next };
}
