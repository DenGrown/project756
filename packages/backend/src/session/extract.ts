/**
 * Odds extraction helpers shared by the browser-session scraper and its tests.
 *
 * These are pure string/shape functions so the parsing rules can be verified
 * without launching a browser.
 */

/** A decimal odds value as rendered: "1.85", "2,10", "12.00". */
export function parseOdds(raw: string): number | null {
  const s = raw.trim().replace(',', '.').replace(/\s/g, '');
  if (!/^\d+(\.\d{1,3})?$/.test(s)) return null;
  const v = Number(s);
  if (!Number.isFinite(v)) return null;
  // Odds are strictly above 1. A bare "1" is a price delta, not a price.
  if (v < 1.01 || v > 1000) return null;
  return v;
}

/** Text short enough and word-like enough to be a team name. */
export function isNameLike(text: string): boolean {
  const t = text.trim();
  if (t.length < 3 || t.length > 40) return false;
  if (/^\d/.test(t)) return false;
  return /\p{L}/u.test(t);
}

/** Split "Home - Away" / "Home v Away" / "Home x Away" style titles. */
export function splitTitle(title: string): [string, string] | null {
  const m = /\s+(?:-|–|—|v|vs|>|x|х)\s+/i.exec(title);
  if (!m) return null;
  const left = title.slice(0, m.index).trim();
  const right = title.slice(m.index + m[0].length).trim();
  if (!left || !right) return null;
  return [left, right];
}

export type MarketRole = 'home' | 'draw' | 'away';

/**
 * Assign a 1X2 / 12 price row to outcome roles.
 * Three prices are 1X2, two prices are 12.
 */
export function rolesForRow(
  values: number[],
): {
  marketType: 'match_winner' | 'match_winner_no_draw';
  odds: Partial<Record<MarketRole, number>>;
} | null {
  if (values.length === 3) {
    return {
      marketType: 'match_winner',
      odds: { home: values[0]!, draw: values[1]!, away: values[2]! },
    };
  }
  if (values.length === 2) {
    return { marketType: 'match_winner_no_draw', odds: { home: values[0]!, away: values[1]! } };
  }
  return null;
}

/** The outcome set a market of this type must cover. */
export function outcomesFor(marketType: string): string[] {
  return marketType === 'match_winner' ? ['home', 'draw', 'away'] : ['home', 'away'];
}

export interface RawMarketRow {
  title: string;
  participants: string[];
  values: number[];
  league: string | null;
  startTime: string | null;
}

/**
 * Turn harvested DOM rows into quotes.
 * Shared by the live scraper and the tests.
 */
export function rowsToQuotes(
  rows: RawMarketRow[],
  build: (args: {
    eventId: string;
    marketId: string;
    outcomeId: string;
    title: string;
    role: MarketRole;
    price: number;
    marketType: string;
    league: string | null;
    startTime: string | null;
  }) => unknown,
): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const assignment = rolesForRow(row.values);
    if (!assignment) continue;

    const slug = row.participants
      .map((p) => p.toLowerCase().replace(/[^a-z0-9]+/gi, '_'))
      .join('_vs_');
    const eventId = `ev_${slug}`;
    const marketId = `${eventId}:${assignment.marketType}`;

    for (const [role, price] of Object.entries(assignment.odds) as Array<[MarketRole, number]>) {
      const outcomeId = `${marketId}:${role}`;
      if (seen.has(outcomeId)) continue;
      seen.add(outcomeId);

      out.push(
        build({
          eventId,
          marketId,
          outcomeId,
          title: row.title,
          role,
          price,
          marketType: assignment.marketType,
          league: row.league,
          startTime: row.startTime,
        }),
      );
    }
  }

  return out;
}