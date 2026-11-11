import type { OddsQuote, RawQuote, SettlementSemantics, SourceId } from '../domain/types.js';

/**
 * Team / participant alias table.
 *
 * Bookmakers write the same club in many ways. Matching on raw strings is not
 * good enough, so we resolve common variants to a canonical token first.
 * Extend this as real data reveals more variants.
 */
const TEAM_ALIASES: Record<string, string[]> = {
  'arsenal': ['ars', 'arsenal fc', 'the gunners', 'ars'],
  'chelsea': ['che', 'chelsea fc', 'the blues', 'che'],
  'real madrid': ['real madrid cf', 'los madridistas', 'rma'],
  'sevilla': ['sevilla fc', 'sev'],
  'bayern munich': ['bayern münchen', 'bayern munchen', 'fc bayern munchen', 'bayern', 'bay'],
  'borussia dortmund': ['bvb', 'dortmund'],
  'inter': ['inter milan', 'internazionale', 'fc internazionale milano', 'int'],
  'napoli': ['ssc napoli', 'nap'],
  'atletico madrid': ['atlético madrid', 'atleti', 'atm', 'atletico de madrid'],
  'valencia': ['valencia cf', 'val'],
  'juventus': ['juve', 'juventus fc', 'juventus turin', 'juv'],
  'roma': ['as roma', 'rom'],
  'porto': ['fc porto', 'por'],
  'benfica': ['sl benfica', 'ben'],
  'liverpool': ['lfc', 'liverpool fc', 'the reds'],
  'manchester city': ['mancity', 'man city', 'mc', 'manchester city fc', 'mcfc'],
  'lakers': ['los angeles lakers', 'la lakers', 'lal'],
  'celtics': ['boston celtics', 'bos', 'celt'],
  't1': ['t1 esports', 'sk telecom t1', 't-one'],
  'gen.g': ['geng', 'gen g', 'geng', 'geng esports'],
  'g2': ['g2 esports', 'g2esports'],
  'fnatic': ['fnc', 'fnatic esports'],
  'navi': ['natus vincere', 'na\'vi', 'navi esports'],
  'faze': ['faze clan', 'fazeclan', 'faze esports'],
  // CS2/MLBB spellings that the reference and the books mix freely.
  'betboom': ['bb', 'bb team', 'betboom team'],
  'pain': ['pain gaming', 'pain esports'],
  'nao copulas': ['naocopulas', 'nao-copulas'],
  'synapse': ['team synapse'],
  'vitality': ['team vitality'],
  'liquid': ['team liquid'],
  'dubai basketball': ['bc dubai', 'dubai'],
  'paris saint germain': ['psg', 'paris sg'],
  'olympique lyonnais': ['lyon', 'ol lyon'],
  'red bull salzburg': ['rb salzburg', 'salzburg'],
  'bayer leverkusen': ['leverkusen', 'bayer 04 leverkusen'],
};

/**
 * Build a lookup: normalized variant -> canonical name.
 *
 * Every key goes through the SAME normalizeName pipeline as the input,
 * otherwise a table entry like "The Reds" would never be found: the input
 * "The Reds" normalizes to "reds", which would not match a raw lookup key.
 */
const ALIAS_LOOKUP: Map<string, string> = (() => {
  const map = new Map<string, string>();
  const add = (variant: string, canonical: string): void => {
    const key = normalizeName(variant);
    if (key) map.set(key, canonical);
  };

  for (const [canonical, variants] of Object.entries(TEAM_ALIASES)) {
    add(canonical, canonical);
    for (const variant of variants) add(variant, canonical);
  }
  return map;
})();

/**
 * Aggressive but deterministic text normalization:
 * strip accents, punctuation, sponsored-name noise and casing.
 *
 * Venues disagree on participant ordering: tennis, MMA, darts and
 * table-tennis books often publish "Lastname, Firstname", while exchanges use
 * "Firstname Lastname". Flipping the comma form before punctuation stripping
 * makes both spellings normalize to the same token sequence. A doubles pair
 * ("A, B/C, D") is flipped on each slash-separated half.
 */
export function normalizeName(input: string): string {
  const flipped = input.includes(',')
    ? input
        .split('/')
        .map((part) => {
          const match = /^([^,\/]+),\s*([^,\/]+)$/.exec(part.trim());
          return match ? `${match[2]!.trim()} ${match[1]!.trim()}` : part.trim();
        })
        .join('/')
    : input;

  return flipped
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // accents
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as)\b/g, ' ') // legal suffixes are noise
    .replace(/\b(esports?|club|fc)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Resolve a name to its canonical team token, or a normalized fallback. */
export function canonicalName(input: string): string {
  const norm = normalizeName(input);
  const resolved = ALIAS_LOOKUP.get(norm) ?? ALIAS_LOOKUP.get(norm.replace(/\s+/g, '')) ?? norm;

  /*
   * Books prefix the same roster with "Team" (Team Liquid, Team Falcons,
   * TEAM 33) while the exchange often omits it. Treat that generic prefix as
   * noise for matching, but keep "Team 1"/"Team 2" intact: those are bracket
   * placeholders and must stay isolated.
   */
  const withoutTeamPrefix = resolved.replace(/^team\s+/, '').trim();
  if (
    withoutTeamPrefix !== ''
    && !/^(?:1|2|12|tbd|tba|home|away)$/.test(withoutTeamPrefix)
  ) {
    return withoutTeamPrefix
      .replace(/\s+(?:team|gaming)$/, '')
      .trim();
  }
  return resolved;
}

/** Canonical tokens of a participant name. */
export function nameTokens(input: string): string[] {
  return canonicalName(input).split(' ').filter(Boolean);
}

/**
 * Two tokens refer to the same thing when they are equal, or when the shorter
 * is a prefix of the longer and is long enough to be discriminating.
 *
 * The 3-character floor is what lets "sea" match "seattle" and "lyon" match
 * "lyonnais" (bookmakers and exchanges write the same club differently) while
 * still refusing to equate unrelated short tokens.
 */
function tokenMatches(a: string, b: string, minPrefix = 3): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= minPrefix && long.startsWith(short);
}

function tokensCovered(small: string[], large: string[]): boolean {
  return small.every((t) => large.some((l) => tokenMatches(t, l)));
}

/**
 * Similarity in [0,1] between two participant names, tolerant of the
 * embellishments venues add ("FC", "SC", "Olympique", "Bayer 04", country
 * prefixes) but strict about the distinguishing part of the name.
 *
 *   1.00  identical canonical names
 *   0.85  one name's tokens are all present in the other's (e.g. "crystal
 *         palace" vs "crystal palace", "tampa bay" vs "tampa bay rays")
 *   0.70  a single distinctive token covers the whole name ("salzburg" vs
 *         "red bull salzburg", "lyon" vs "olympique lyonnais")
 *   0.00  otherwise ("manchester united" vs "manchester city")
 */
export function nameMatchScore(a: string, b: string): number {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (!ta.length || !tb.length) return 0;
  if (ta.join(' ') === tb.join(' ')) return 1;

  const [small, large] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  if (tokensCovered(small, large)) return small.length >= 2 ? 0.85 : 0.7;
  return 0;
}

/**
 * Index of the participant a team label belongs to, or -1 when it is not
 * clearly one of them. Used to translate a venue's per-outcome label
 * ("Seattle wins", "Tie") into a home / away / draw role.
 */
export function matchParticipant(label: string, participants: string[]): number {
  const scores = participants.map((p) => nameMatchScore(label, p));
  let bestIndex = -1;
  let best = 0;
  let second = 0;
  scores.forEach((score, index) => {
    if (score > best) {
      second = best;
      best = score;
      bestIndex = index;
    } else if (score > second) {
      second = score;
    }
  });
  return best >= 0.6 && best > second ? bestIndex : -1;
}

/**
 * Split an event title into participants. Handles the common "A vs B",
 * "A v B", "A - B" and "A @ B" separators.
 */
export function splitParticipants(title: string): string[] {
  const match = /\s+(?:vs\.?|v\.?|[-–—]|@)\s+/i.exec(title);
  if (!match) return [];
  const index = match.index;
  const left = title.slice(0, index).trim();
  const right = title.slice(index + match[0].length).trim();
  if (!left || !right) return [];
  return [left, right];
}

/** Settlement semantics for a plain decimal-odds market. */
function decimalSemantics(odds: number): SettlementSemantics {
  return {
    model: 'stake_included',
    payoutIfHit: odds,
    payoutIfMiss: 0,
    refundOnMiss: false,
    notes: 'Stake included in the quoted multiplier; a losing stake returns zero.',
  };
}

/**
 * Settlement semantics for a binary contract share priced at `price` with a
 * known payout. Deliberately NOT expressed as decimal odds.
 */
function contractSemantics(price: number, payout: number): SettlementSemantics {
  return {
    model: 'binary_share',
    payoutIfHit: payout,
    payoutIfMiss: 0,
    refundOnMiss: false,
    notes: `Pay ${price} per share, receive ${payout} if the outcome resolves in your favour, else zero.`,
  };
}

/**
 * Coerce a raw value to a number. Raw values may arrive as text ("+150",
 * "2,10"), so this is the only place that interprets the source convention.
 */
function asNumber(value: number | string): number {
  if (typeof value === 'number') return value;
  return Number(value.trim().replace(',', '.'));
}

/**
 * Convert a raw quote into our normalized model.
 *
 * The raw value is preserved verbatim in `raw`; every interpretation lives in
 * the derived fields and is traceable back to it.
 */
export function normalizeQuote(
  raw: RawQuote,
  opts: { observedAt: Date },
): OddsQuote {
  const observedAt = opts.observedAt.toISOString();
  const currency = raw.currency ?? 'USD';
  const commissionRate = raw.commissionRate ?? 0;
  const side = raw.side ?? 'yes';

  let decimalOdds: number | null = null;
  let contractPrice: number | null = null;
  let contractPayout: number | null = null;
  let settlementRules: SettlementSemantics = {
    model: 'unknown',
    payoutIfHit: null,
    payoutIfMiss: null,
    refundOnMiss: false,
  };
  let isArbitrageEligible = false;
  let ineligibilityReason: string | null = null;

  switch (raw.oddsType) {
    case 'decimal': {
      const value = asNumber(raw.rawValue);
      if (!Number.isFinite(value) || value <= 1) {
        ineligibilityReason = `Decimal odds must be a finite number greater than 1, received ${raw.rawValue}.`;
      } else {
        decimalOdds = value;
        settlementRules = decimalSemantics(value);
        isArbitrageEligible = true;
      }
      break;
    }
    case 'american': {
      const v = asNumber(raw.rawValue);
      const decimal = v > 0 ? 1 + v / 100 : 1 + 100 / Math.abs(v);
      if (!Number.isFinite(decimal) || decimal <= 1) {
        ineligibilityReason = `American odds ${raw.rawValue} could not be converted to decimal odds.`;
      } else {
        decimalOdds = decimal;
        settlementRules = decimalSemantics(decimal);
        isArbitrageEligible = true;
      }
      break;
    }
    case 'fractional': {
      const [numText, denText] = String(raw.rawValue).split('/');
      const num = Number(numText);
      const den = Number(denText);
      const decimal = 1 + num / den;
      if (!Number.isFinite(decimal) || decimal <= 1) {
        ineligibilityReason = `Fractional odds ${raw.rawValue} could not be converted.`;
      } else {
        decimalOdds = decimal;
        settlementRules = decimalSemantics(decimal);
        isArbitrageEligible = true;
      }
      break;
    }
    case 'contract_price': {
      const price = asNumber(raw.rawValue);
      const payoutMeta = raw.metadata?.payout;
      const payout = typeof payoutMeta === 'number' && payoutMeta > 0 ? payoutMeta : 1;

      if (!Number.isFinite(price) || price <= 0 || price > 1) {
        ineligibilityReason = `Contract price must lie in (0, 1], received ${raw.rawValue}.`;
      } else {
        contractPrice = price;
        contractPayout = payout;
        settlementRules = contractSemantics(price, payout);
        // Eligible, but on the contract (cash-flow) path, not the odds path.
        // decimalOdds deliberately stays null.
        isArbitrageEligible = true;
      }
      break;
    }
    default: {
      ineligibilityReason = `Unsupported odds type: ${String(raw.oddsType)}`;
    }
  }

  if (raw.marketStatus && raw.marketStatus !== 'open') {
    isArbitrageEligible = false;
    ineligibilityReason = `Market status is ${raw.marketStatus}, not open.`;
  }

  const id = `${raw.sourceId}:${raw.externalOutcomeId}:${raw.rawValue}`;

  // Preserve the venue's clickable event link. Adapters may put it either on
  // the raw quote or in metadata; both forms are accepted for compatibility.
  const eventUrl = raw.eventUrl ??
    (typeof raw.metadata?.eventUrl === 'string' ? raw.metadata.eventUrl : null);

  // Outcome sets as declared by the venue, normalized to comparable roles.
  const declared = raw.metadata?.outcomes;
  const declaredOutcomes = Array.isArray(declared)
    ? declared.map((o) => String(o).trim().toLowerCase())
    : [];

  const { marketType, line } = classifyMarket(raw.rawMarketTitle);

  return {
    id,
    sourceId: raw.sourceId,
    raw,
    canonicalEventId: null,
    marketType,
    line,
    declaredOutcomes,
    settlementRules,
    outcomeId: raw.externalOutcomeId,
    outcomeLabel: raw.rawOutcomeLabel,
    side,
    decimalOdds,
    contractPrice,
    contractPayout,
    currency,
    commissionRate,
    liquidity: raw.liquidity ?? null,
    observedAt,
    sourceUpdatedAt: raw.sourceUpdatedAt ?? null,
    marketStatus: raw.marketStatus ?? 'unknown',
    isArbitrageEligible,
    ineligibilityReason,
    eventUrl,
    isDemo: false,
  };
}

/** Sources whose data comes from an automated browser session, not an API. */
export function isSessionSource(sourceId: SourceId): boolean {
  return SESSION_SOURCES.has(sourceId);
}

/**
 * Flip a quote's home/away roles.
 *
 * Used when a venue writes the fixture in the opposite team order to the
 * canonical event: its "home" is the canonical away side. The draw is
 * orientation-free, so it never moves. Everything downstream (basket roles,
 * group keys, the distinct-team guard) then sees canonical roles.
 */
export function swapHomeAway(quote: OddsQuote): OddsQuote {
  const flip = (role: string): string => {
    const lower = role.trim().toLowerCase();
    if (lower === 'home' || lower === '1' || lower === 'h' || lower === 'team 1' || lower === 'homewin') return 'away';
    if (lower === 'away' || lower === '2' || lower === 'a' || lower === 'team 2' || lower === 'awaywin') return 'home';
    return role;
  };
  const metadataRole = quote.raw.metadata?.role;
  /*
   * A bookmaker's decimal quote carries `side` as the YES/NO view of its role
   * (away is published as "no"), so it moves with the role. A contract quote's
   * side is the YES token of its own market and must never be touched.
   */
  const swapSide = quote.raw.oddsType !== 'contract_price'
    && (quote.side === 'yes' || quote.side === 'no');
  const side = swapSide ? (quote.side === 'yes' ? 'no' : 'yes') : quote.side;
  return {
    ...quote,
    side,
    outcomeLabel: flip(quote.outcomeLabel),
    declaredOutcomes: quote.declaredOutcomes.map(flip),
    raw: {
      ...quote.raw,
      side,
      metadata: quote.raw.metadata
        ? {
            ...quote.raw.metadata,
            role: typeof metadataRole === 'string' ? flip(metadataRole) : metadataRole,
          }
        : quote.raw.metadata,
    },
  };
}

const SESSION_SOURCES = new Set<SourceId>(['riobet', 'duel', 'bcgame', 'roobet']);

/** Classify a market from its title. Returns 'unsupported' when unclear. */
export function classifyMarket(title: string): {
  marketType: OddsQuote['marketType'];
  line: number | null;
} {
  const t = title.toLowerCase();

  /*
   * A per-map winner is its own market family, checked before the generic
   * winner branch below: "Map 4 Winner" would otherwise classify as a plain
   * match winner, and map 4 would be free to pair with map 1.
   */
  const mapWinner = /\b(?:map|game)\s*(\d+)\s*[.:]?\s*winner\b/.exec(t);
  if (mapWinner) return { marketType: 'map_winner', line: Number(mapWinner[1]) };

  if (/\b(?:12|winner incl|draw no bet)\b/.test(t)) {
    return { marketType: 'match_winner_no_draw', line: null };
  }
  if (/\b(?:1x2|match winner|moneyline|winner|to win|3-way)\b/.test(t)) {
    return { marketType: 'match_winner', line: null };
  }
  const total = /\bover\s*\/\s*under\s*([\d.]+)/.exec(t) ?? /\btotal\s*([\d.]+)/.exec(t);
  if (total) {
    return { marketType: 'total_points', line: Number(total[1]) };
  }
  const handicap = /\b(?:handicap|spread|asian line)\s*(-?[\d.]+)/.exec(t);
  if (handicap) {
    return { marketType: 'handicap', line: Number(handicap[1]) };
  }
  if (/\bmap\s*(\d+)\b/.test(t)) {
    const m = /\bmap\s*(\d+)/.exec(t);
    return { marketType: 'map_winner', line: m ? Number(m[1]) : null };
  }
  if (/\b(yes|no)\b/.test(t) || t.length > 0) {
    // Bare yes/no contract.
    if (/^(yes|no)$/i.test(title.trim())) return { marketType: 'binary_yes_no', line: null };
  }

  return { marketType: 'unsupported', line: null };
}
