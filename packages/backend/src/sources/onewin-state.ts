/**
 * Stateful 1win live odds (opt-in, default off).
 *
 * The live Socket.IO feed sends a full base-odds snapshot for a match and then
 * label-less deltas: a later frame often contains only `{ id, cf, status }`.
 * The naive collector overwrites its per-match map on every frame, so the last
 * frame of a cycle frequently has no `outcome`/`name` and produces no quotes.
 *
 * This module keeps the snapshot and applies deltas by stable `group.id` /
 * `odd.id`. Labels and outcome roles survive; `cf` and `status` are updated
 * only when the frame actually carries them. A price's observation time is
 * refreshed only when its `cf` is present, so a carried-forward price remains
 * visibly old and can be filtered before it reaches a quote.
 *
 * Nothing here writes to the database, the public feed or any other shared
 * state. The live worker opt-in is `SCRAPE_LIVE_1WIN_STATEFUL=true`; when the
 * flag is absent/false the worker keeps its existing naive path.
 */
import type {
  OneWinGroup,
  OneWinMatch,
  OneWinOdd,
  OneWinQuoteOptions,
  OneWinWsData,
} from './onewin.js';
import type { RawQuote } from '../domain/types.js';
import { oneWinQuotes } from './onewin.js';
import {
  ONEWIN_WINNER_GROUP_ID,
  oneWinGroupForEsports,
} from './onewin-groups.js';

export { ONEWIN_WINNER_GROUP_ID, oneWinGroupForEsports };

export type OneWinFrameKind = 'snapshot' | 'delta';

export interface OneWinOddState {
  id: string;
  cf: number | null;
  outcome: string | null;
  name: string | null;
  status: number | null;
  /** ISO time when `cf` was last actually received, never when it was carried. */
  observedAt: string | null;
}

export interface OneWinGroupState {
  id: string;
  name: string | null;
  isBase: boolean | null;
  odds: Record<string, OneWinOddState>;
}

export interface OneWinMatchState {
  matchId: number;
  groups: Record<string, OneWinGroupState>;
  /** False until the first snapshot after a connect/reconnect. */
  ready: boolean;
}

export interface OneWinState {
  connected: boolean;
  matches: Record<string, OneWinMatchState>;
}

export interface OneWinStateViewOptions {
  now: Date;
  /** When set, carried prices older than this are omitted from the quote view. */
  maxAgeMs?: number;
}

export interface OneWinStateQuoteOptions extends OneWinQuoteOptions {
  /** Drop carried prices older than this before building quotes. */
  maxCarryAgeMs?: number;
}

export interface OneWinFreshnessEntry {
  groupId: string;
  oddId: string;
  observedAt: string | null;
  ageMs: number | null;
  fresh: boolean;
}

function stringId(value: number | string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

function optionalText(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

export function createOneWinState(): OneWinState {
  return { connected: false, matches: {} };
}

/** A new socket always starts unready: only a fresh snapshot may re-enable quotes. */
export function connectOneWinState(
  state: OneWinState,
  activeMatchIds?: readonly number[],
): OneWinState {
  const active = activeMatchIds ? new Set(activeMatchIds) : null;
  const matches: Record<string, OneWinMatchState> = {};
  for (const [key, match] of Object.entries(state.matches)) {
    if (active && !active.has(match.matchId)) continue;
    matches[key] = { ...match, ready: false };
  }
  return { connected: true, matches };
}

/** A closed socket keeps its last data for history but can no longer emit. */
export function disconnectOneWinState(state: OneWinState): OneWinState {
  const matches: Record<string, OneWinMatchState> = {};
  for (const [key, match] of Object.entries(state.matches)) {
    matches[key] = { ...match, ready: false };
  }
  return { connected: false, matches };
}

function snapshotOdd(odd: OneWinOdd, observedAt: string): OneWinOddState | null {
  const id = stringId(odd.id);
  if (!id) return null;
  const price = odd.cf === undefined ? null : Number(odd.cf);
  const status = odd.status === undefined ? null : Number(odd.status);
  return {
    id,
    cf: price !== null && Number.isFinite(price) ? price : null,
    outcome: optionalText(odd.outcome),
    name: optionalText(odd.name),
    status: status !== null && Number.isFinite(status) ? status : null,
    observedAt,
  };
}

function mergeOdd(
  previous: OneWinOddState | undefined,
  odd: OneWinOdd,
  observedAt: string,
): OneWinOddState | null {
  const id = stringId(odd.id);
  if (!id) return null;

  let cf = previous?.cf ?? null;
  let updatedAt = previous?.observedAt ?? null;
  if (odd.cf !== undefined) {
    const price = Number(odd.cf);
    if (Number.isFinite(price)) {
      cf = price;
      updatedAt = observedAt;
    }
  }

  let status = previous?.status ?? null;
  if (odd.status !== undefined) {
    const next = Number(odd.status);
    if (Number.isFinite(next)) status = next;
  }

  return {
    id,
    cf,
    outcome: optionalText(odd.outcome) ?? previous?.outcome ?? null,
    name: optionalText(odd.name) ?? previous?.name ?? null,
    status,
    observedAt: updatedAt,
  };
}

function cloneMatch(match: OneWinMatchState): OneWinMatchState {
  const groups: Record<string, OneWinGroupState> = {};
  for (const [groupId, group] of Object.entries(match.groups)) {
    groups[groupId] = { ...group, odds: { ...group.odds } };
  }
  return { matchId: match.matchId, ready: match.ready, groups };
}

function snapshotMatch(
  matchId: number,
  data: OneWinWsData,
  observedAt: string,
): OneWinMatchState {
  const groups: Record<string, OneWinGroupState> = {};
  for (const group of data.oddsGroups ?? []) {
    const groupId = stringId(group.id);
    if (!groupId) continue;
    const odds: Record<string, OneWinOddState> = {};
    for (const odd of group.oddsList ?? []) {
      const merged = snapshotOdd(odd, observedAt);
      if (merged) odds[merged.id] = merged;
    }
    groups[groupId] = {
      id: groupId,
      name: optionalText(group.name),
      isBase: group.isBase ?? null,
      odds,
    };
  }
  return { matchId, ready: true, groups };
}

function mergeMatch(
  match: OneWinMatchState,
  data: OneWinWsData,
  observedAt: string,
): OneWinMatchState {
  const next = cloneMatch(match);
  for (const group of data.oddsGroups ?? []) {
    const groupId = stringId(group.id);
    if (!groupId) continue;

    const previous = next.groups[groupId];
    const mergedGroup: OneWinGroupState = previous ?? {
      id: groupId,
      name: null,
      isBase: null,
      odds: {},
    };
    const name = optionalText(group.name);
    if (name) mergedGroup.name = name;
    if (group.isBase !== undefined) mergedGroup.isBase = group.isBase;

    for (const odd of group.oddsList ?? []) {
      const oddId = stringId(odd.id);
      if (!oddId) continue;
      const merged = mergeOdd(mergedGroup.odds[oddId], odd, observedAt);
      if (merged) mergedGroup.odds[merged.id] = merged;
    }
    next.groups[groupId] = mergedGroup;
  }
  return next;
}

/**
 * Apply one pushed frame. Snapshot replaces the match state; delta merges by
 * stable ids and preserves labels/outcomes. A delta received before the first
 * post-reconnect snapshot is ignored, so an old pre-reconnect price can never
 * be extended by a partial update.
 *
 * `kind` is supplied by the transport (first frame per match on a socket =
 * snapshot). When omitted, an unknown/unready match is treated as a snapshot
 * for unit-test convenience; the live path always passes the explicit kind.
 */
export function applyOneWinFrame(
  state: OneWinState,
  data: OneWinWsData,
  observedAt: Date,
  kind?: OneWinFrameKind,
): OneWinState {
  if (!state.connected) return state;
  const matchId = data.matchId;
  if (!matchId) return state;

  const key = String(matchId);
  const previous = state.matches[key];
  const effectiveKind: OneWinFrameKind =
    kind ?? (!previous || !previous.ready ? 'snapshot' : 'delta');
  if (effectiveKind === 'delta' && (!previous || !previous.ready)) return state;

  const at = observedAt.toISOString();
  const nextMatch = effectiveKind === 'snapshot'
    ? snapshotMatch(matchId, data, at)
    : mergeMatch(previous!, data, at);

  return {
    connected: true,
    matches: { ...state.matches, [key]: nextMatch },
  };
}

/** Age of the last received price, or null when the outcome has no price/time. */
export function oneWinOddAgeMs(
  odd: OneWinOddState,
  now: Date,
): number | null {
  if (!odd.observedAt) return null;
  const observed = Date.parse(odd.observedAt);
  if (!Number.isFinite(observed)) return null;
  return Math.max(0, now.getTime() - observed);
}

export function isOneWinOddFresh(
  odd: OneWinOddState,
  now: Date,
  maxAgeMs: number,
): boolean {
  const age = oneWinOddAgeMs(odd, now);
  return age !== null && age <= maxAgeMs;
}

/** Per-outcome freshness view, used by tests and diagnostics. */
export function oneWinStateFreshness(
  match: OneWinMatchState,
  now: Date,
  maxAgeMs: number,
): OneWinFreshnessEntry[] {
  return Object.values(match.groups).flatMap((group) =>
    Object.values(group.odds).map((odd) => ({
      groupId: group.id,
      oddId: odd.id,
      observedAt: odd.observedAt,
      ageMs: oneWinOddAgeMs(odd, now),
      fresh: odd.cf !== null && isOneWinOddFresh(odd, now, maxAgeMs),
    })),
  );
}

/**
 * Materialize current state as wire-shaped groups. Old carried prices are
 * omitted when `maxAgeMs` is set; their labels remain in state, so no data is
 * mutated by reading a view.
 */
export function oneWinStateOddsGroups(
  match: OneWinMatchState,
  opts: OneWinStateViewOptions,
): OneWinGroup[] {
  const { now, maxAgeMs } = opts;
  return Object.values(match.groups).map((group) => ({
    id: group.id,
    name: group.name ?? undefined,
    isBase: group.isBase ?? undefined,
    oddsList: Object.values(group.odds)
      .filter((odd) =>
        odd.cf !== null &&
        (maxAgeMs === undefined || isOneWinOddFresh(odd, now, maxAgeMs)),
      )
      .map((odd) => ({
        id: odd.id,
        cf: odd.cf ?? undefined,
        outcome: odd.outcome ?? undefined,
        name: odd.name ?? undefined,
        status: odd.status ?? undefined,
        observedAt: odd.observedAt ?? undefined,
      })),
  }));
}

/** Full state -> quotes, with exact esports Winner selection and age gating. */
export function oneWinStateQuotes(
  state: OneWinState,
  match: OneWinMatch,
  sport: string,
  now: Date,
  opts: OneWinStateQuoteOptions = {},
): RawQuote[] {
  const matchId = match.id;
  if (!state.connected || !matchId) return [];
  const matchState = state.matches[String(matchId)];
  if (!matchState?.ready) return [];

  const groups = oneWinStateOddsGroups(matchState, {
    now,
    maxAgeMs: opts.maxCarryAgeMs,
  });
  return oneWinQuotes(
    match,
    { matchId, oddsGroups: groups },
    sport,
    now,
    {
      ...(opts.live ? { live: true } : {}),
      groupSelector: oneWinGroupForEsports,
    },
  );
}

/**
 * The only switch. Default false keeps the public feed on the existing naive
 * collector; nothing in the stateful modules runs (or writes) unless this is
 * explicitly true.
 */
export function oneWinStatefulEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.SCRAPE_LIVE_1WIN_STATEFUL;
  if (raw === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}
