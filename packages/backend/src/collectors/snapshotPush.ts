import type { SourceId } from '../domain/types.js';
import { SNAPSHOT_SOURCES, type SourceSnapshot } from './snapshots.js';

export const SNAPSHOT_PUSH_TYPE = 'project756:collector-snapshot';
export const SNAPSHOT_PUSH_VERSION = 1;

export interface SnapshotPushMessage {
  type: typeof SNAPSHOT_PUSH_TYPE;
  version: typeof SNAPSHOT_PUSH_VERSION;
  role: 'prematch' | 'live';
  sourceId: SourceId;
  snapshot: SourceSnapshot;
}

type Send = (message: unknown) => boolean;

/**
 * Worker -> supervisor fast path. Returns false when the worker was not started
 * with an IPC channel (manual worker) or the channel is closed; SQLite remains
 * the durable fallback in either case.
 */
export function sendSnapshotPush(
  snapshot: SourceSnapshot,
  role: 'prematch' | 'live',
  send: Send | undefined = process.send?.bind(process) as Send | undefined,
): boolean {
  if (!send || process.connected === false) return false;
  const message: SnapshotPushMessage = {
    type: SNAPSHOT_PUSH_TYPE,
    version: SNAPSHOT_PUSH_VERSION,
    role,
    sourceId: snapshot.sourceId,
    snapshot,
  };
  try {
    // A false return means the channel is backed up, not that the message was
    // rejected. Never make the SQLite write depend on this value.
    return send(message);
  } catch {
    return false;
  }
}

/** Validate an untrusted IPC message from a worker before it reaches the hub cache. */
export function parseSnapshotPushMessage(value: unknown): SnapshotPushMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Partial<SnapshotPushMessage>;
  if (message.type !== SNAPSHOT_PUSH_TYPE) return null;
  if (message.version !== SNAPSHOT_PUSH_VERSION) return null;
  if (message.role !== 'prematch' && message.role !== 'live') return null;
  if (typeof message.sourceId !== 'string' || !SNAPSHOT_SOURCES.includes(message.sourceId as SourceId)) {
    return null;
  }
  const snapshot = message.snapshot;
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (snapshot.sourceId !== message.sourceId) return null;
  if (typeof snapshot.batchId !== 'string' || snapshot.batchId.length === 0) return null;
  if (typeof snapshot.capturedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.capturedAt))) {
    return null;
  }
  if (!Array.isArray(snapshot.quotes)) return null;
  return message as SnapshotPushMessage;
}
