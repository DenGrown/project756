/**
 * Venue profiles for browser-session scraping.
 *
 * These are white-label sportsbooks running the same BetBy engine, so they
 * share URL patterns. Each entry is verified against the live site.
 */
export type VenueKey = 'riobet' | 'duel' | 'bcgame' | 'roobet' | '500casino';

export interface VenueProfile {
  key: VenueKey;
  displayName: string;
  /** Sportsbook page we drive the browser to. */
  sportUrl: string;
  /** Locale to request so team names come back in a stable alphabet. */
  locale: string;
  /** Extra path segments some brands require. */
  language: string;
  /**
   * Tabs to click before reading. Several brands default to a casino tab and
   * need an explicit switch into prematch/sportsbook.
   */
  tabs: string[];
  /** Sport-specific routes, tried in order; some brands only render per sport. */
  routes: string[];
  /**
   * Whether this venue may be opened on the Live tab. Live needs frequent
   * refreshes, and a venue that answers them with a security check must be
   * left on prematch only.
   */
  live: boolean;
}

// Known BetBy esports routes verified on the requested brands. The product is
// esports-only, so the old soccer/basketball/American-football pages are not
// visited; the snapshot can still contain them, and the pipeline filters them.
const SPORT_PATHS = [
  'counter-strike-109',
  'dota-2-111',
] as const;

const bcgameRoutes = [
  'https://bc.game/sports',
  ...SPORT_PATHS.map((sport) => `https://bc.game/sports/${sport}`),
];
const roobetRoutes = [
  'https://roobet.com/sports',
  'https://roobet.com/en/sports/counter-strike-109',
  'https://roobet.com/en/sports/dota-2-111',
];
const duelRoutes = [
  'https://duel.com/sports',
  ...SPORT_PATHS.map((sport) => `https://duel.com/sports?bt-path=/${sport}`),
];

export const VENUE_PROFILES: Record<VenueKey, VenueProfile> = {
  riobet: {
    key: 'riobet',
    displayName: 'Riobet',
    sportUrl: 'https://riobet.com/en/sport',
    locale: 'en-US',
    language: 'en',
    tabs: ['Pre-match', 'Sports'],
    routes: ['https://riobet.com/en/sport'],
    live: true,
  },
  duel: {
    key: 'duel',
    displayName: 'Duel.com',
    sportUrl: 'https://duel.com/sports',
    locale: 'en-US',
    language: 'en',
    tabs: ['Pre-match', 'Sports', 'Прематч', 'Спорт'],
    routes: duelRoutes,
    // Duel answers frequent refreshes with its own security check, so it stays
    // prematch-only. Live needs a much faster cadence than prematch.
    live: false,
  },
  bcgame: {
    key: 'bcgame',
    displayName: 'BC.Game',
    sportUrl: 'https://bc.game/sports',
    locale: 'en-US',
    language: 'en',
    tabs: ['Pre-match', 'Sports'],
    routes: bcgameRoutes,
    live: true,
  },
  roobet: {
    key: 'roobet',
    displayName: 'Roobet',
    sportUrl: 'https://roobet.com/sports',
    locale: 'en-US',
    language: 'en',
    tabs: ['Pre-match', 'Sports'],
    /*
     * Verified 17.10.2026: the bare /sports route loads the full BetBy book in
     * English (19 prematch chunks, ~5500 quotes) - the old sport subroute was
     * only needed when /ru/sports redirected to the casino feed. The
     * Counter-Strike route stays as a fallback if the root ever regresses.
     */
    routes: [
      'https://roobet.com/sports',
      'https://roobet.com/sports/counter-strike-109',
      'https://roobet.com/sports/soccer-1',
    ],
    // In-play was observed to go stale or fail while the prematch book stayed
    // healthy. Do not publish it as fresh until the live path is re-verified.
    live: false,
  },
  '500casino': {
    key: '500casino',
    displayName: '500 Casino',
    sportUrl: 'https://500.casino/sports',
    locale: 'en-US',
    language: 'en',
    tabs: ['Sports', 'Sportsbook', 'Pre-match'],
    routes: ['https://500.casino/sports'],
    live: true,
  },
};

/**
 * Map a source id to the browser venue that serves it, when it has one.
 * Non-browser sources (Polymarket, Kalshi) have no venue profile.
 */
export function venueForSource(sourceId: string): VenueKey | null {
  return Object.prototype.hasOwnProperty.call(VENUE_PROFILES, sourceId)
    ? (sourceId as VenueKey)
    : null;
}
