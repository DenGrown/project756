/**
 * Frame-level clock from the stream. Unchanged rows are not re-sent in deltas,
 * so their `lastSeenAt` is intentionally old; the operator must still see the
 * row as checked now. A module-level value avoids a React commit on every tick;
 * the existing 1 s row/live timers read it and refresh their own text.
 */
let seenAt: string | null = null;

export function setStreamSeenAt(value: string | null | undefined): void {
  if (typeof value === 'string' && value.length > 0) seenAt = value;
}

export function getStreamSeenAt(): string | null {
  return seenAt;
}
