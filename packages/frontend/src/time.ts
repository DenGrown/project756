/**
 * The backend sends ISO timestamps in UTC (`...Z`). The operator compares them
 * with the local system clock, so every human-readable time in the UI must be
 * formatted in the browser's local timezone. Slicing the ISO string showed UTC
 * and looked like a multi-hour delay.
 */
const clockFormatter = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const dateTimeFormatter = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function parsed(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Local `HH:MM:SS`, matching the operator's system clock. */
export function formatLocalClock(iso: string | null | undefined): string {
  const date = parsed(iso);
  return date ? clockFormatter.format(date) : '—';
}

/** Full local date and time, used in tooltips. */
export function formatLocalDateTime(iso: string | null | undefined): string {
  const date = parsed(iso);
  return date ? dateTimeFormatter.format(date) : '—';
}
