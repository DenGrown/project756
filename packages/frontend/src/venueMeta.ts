/**
 * Shared venue display metadata.
 *
 * The backend emits machine ids (`fonbet`, `winline`, `bcgame`, ...). Cards and
 * filters must never expose those raw ids when a readable name is known, and a
 * missing `/venues/<id>.png` must still leave a readable venue in the DOM.
 */
export interface VenueBadgeMeta {
  /** Short mark used when the logo file is unavailable. */
  label: string;
  background: string;
  color?: string;
}

export const VENUE_LABELS: Record<string, string> = {
  '1win': '1win',
  '500casino': '500 Casino',
  polymarket: 'Polymarket',
  kalshi: 'Kalshi',
  pinnacle: 'Pinnacle',
  bcgame: 'BC.Game',
  betboom: 'BetBoom',
  cloudbet: 'Cloudbet',
  melbet: 'Melbet',
  riobet: 'Riobet',
  duel: 'Duel.com',
  roobet: 'Roobet',
  olimpbet: 'Olimpbet',
  pari: 'PARI',
  fonbet: 'Fonbet',
  shuffle: 'Shuffle',
  stake: 'Stake',
  winline: 'Winline',
  zenit: 'Zenit',
  vbet: 'VBet',
};

export const VENUE_BADGES: Record<string, VenueBadgeMeta> = {
  '1win': { label: '1W', background: '#f6b51e', color: '#16120a' },
  '500casino': { label: '500', background: '#ef4444' },
  bcgame: { label: 'BC', background: '#45c57c', color: '#07120a' },
  betboom: { label: 'BB', background: '#ef4b3f' },
  cloudbet: { label: 'C', background: '#0ea5e9' },
  duel: { label: 'D', background: '#22c55e', color: '#07120a' },
  fonbet: { label: 'F', background: '#2563eb' },
  kalshi: { label: 'K', background: '#111827', color: '#ffffff' },
  melbet: { label: 'M', background: '#b45309' },
  olimpbet: { label: 'O', background: '#ef4444' },
  pari: { label: 'P', background: '#dc2626' },
  polymarket: { label: 'P', background: '#2d6cff' },
  riobet: { label: 'R', background: '#a855f7' },
  roobet: { label: 'R', background: '#f97316' },
  shuffle: { label: 'S', background: '#8b5cf6' },
  stake: { label: 'S', background: '#1e40af' },
  winline: { label: 'W', background: '#f59e0b', color: '#171006' },
  zenit: { label: 'Z', background: '#1d4ed8' },
  vbet: { label: 'V', background: '#0891b2' },
  pinnacle: { label: 'P', background: '#111827' },
};

export function venueLabel(id: string): string {
  return VENUE_LABELS[id] ?? id;
}

/**
 * Melbet's API still lives on .com, but the operator-facing event links must
 * use the .ru storefront. Older pinned snapshots may still carry a .com URL,
 * so normalize at render time as well as in the adapter.
 */
export function venueEventUrl(sourceId: string, url: string | null | undefined): string | null {
  if (!url) return null;
  if (sourceId === 'melbet') {
    return url.replace(/^https?:\/\/(?:www\.)?melbet\.com(?=\/|$)/i, 'https://melbet.ru');
  }
  return url;
}

/** Two-letter mark for a source without a hand-written badge. */
export function venueInitials(label: string): string {
  return label
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('') || '?';
}

export function venueBadgeMeta(id: string, label = venueLabel(id)): VenueBadgeMeta {
  return VENUE_BADGES[id] ?? {
    label: venueInitials(label),
    background: '#334155',
  };
}
