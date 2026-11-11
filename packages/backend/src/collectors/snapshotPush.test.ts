import { describe, expect, it } from 'vitest';
import type { SourceSnapshot } from './snapshots.js';
import {
  parseSnapshotPushMessage,
  sendSnapshotPush,
  SNAPSHOT_PUSH_TYPE,
} from './snapshotPush.js';

const snapshot: SourceSnapshot = {
  sourceId: 'duel',
  batchId: 'batch-1',
  capturedAt: new Date().toISOString(),
  quotes: [],
};

describe('collector snapshot IPC', () => {
  it('sends a versioned live snapshot message', () => {
    const sent: unknown[] = [];
    expect(sendSnapshotPush(snapshot, 'live', (message) => {
      sent.push(message);
      return true;
    })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(parseSnapshotPushMessage(sent[0])).toMatchObject({
      type: SNAPSHOT_PUSH_TYPE,
      version: 1,
      role: 'live',
      sourceId: 'duel',
    });
  });

  it('rejects a snapshot whose payload belongs to another source', () => {
    expect(parseSnapshotPushMessage({
      type: SNAPSHOT_PUSH_TYPE,
      version: 1,
      role: 'live',
      sourceId: 'duel',
      snapshot: { ...snapshot, sourceId: 'bcgame' },
    })).toBeNull();
  });

  it('rejects a closed/missing channel without throwing', () => {
    expect(sendSnapshotPush(snapshot, 'live', () => false)).toBe(false);
    expect(sendSnapshotPush(snapshot, 'live', () => {
      throw new Error('channel closed');
    })).toBe(false);
  });
});
