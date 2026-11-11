import type { ArbitrageOpportunity } from '../api';

export type EsportsGameFilter = 'all' | 'cs2' | 'dota-2' | 'lol' | 'valorant';

export function esportsGameOf(row: ArbitrageOpportunity): EsportsGameFilter {
  for (const leg of row.legs) {
    const game = leg.esportsGame;
    if (game === 'cs2' || game === 'dota-2' || game === 'lol' || game === 'valorant') {
      return game;
    }
  }
  const text = `${row.eventTitle} ${row.legs.map((leg) => leg.esportsGame ?? '').join(' ')}`.toLowerCase();
  if (/\bcs2\b|counter[-_ ]?strike|csgo/.test(text)) return 'cs2';
  if (/\bdota(?:2|-2)?\b/.test(text)) return 'dota-2';
  if (/\blol\b|league[-_ ]of[-_ ]legends/.test(text)) return 'lol';
  if (/\bvalorant\b/.test(text)) return 'valorant';
  return 'all';
}

interface Props {
  rows: ArbitrageOpportunity[];
  value: EsportsGameFilter;
  onChange: (game: EsportsGameFilter) => void;
}

export interface EsportsTile {
  key: EsportsGameFilter;
  label: string;
  short: string;
  from: string;
  to: string;
  pastel: string;
  accent: string;
  glyph: string;
}

export const ESPORTS_TILES: EsportsTile[] = [
  { key: 'all', label: 'Весь киберспорт', short: 'ВСЕ', from: '#26164f', to: '#0d1736', pastel: '#E9E3FF', accent: '#a99cff', glyph: '◈' },
  { key: 'cs2', label: 'CS2', short: 'CS2', from: '#3b2a10', to: '#151516', pastel: '#F1E5D5', accent: '#f3b34c', glyph: '⊕' },
  { key: 'dota-2', label: 'Dota 2', short: 'DOTA', from: '#43151b', to: '#1a1015', pastel: '#F3DCDE', accent: '#f05d68', glyph: '◆' },
  { key: 'lol', label: 'LoL', short: 'LOL', from: '#102c40', to: '#111827', pastel: '#DDEBF7', accent: '#62b5f5', glyph: '♛' },
  { key: 'valorant', label: 'Valorant', short: 'VAL', from: '#3b1b35', to: '#17121d', pastel: '#EADFF2', accent: '#ff6b94', glyph: 'V' },
];

function Count({ value }: { value: number }) {
  return <small className="esports-card-count">{value} вилок</small>;
}

export default function EsportsTiles({ rows, value, onChange }: Props) {
  const counts = new Map<EsportsGameFilter, number>();
  for (const row of rows) {
    const game = esportsGameOf(row);
    counts.set(game, (counts.get(game) ?? 0) + 1);
  }
  counts.set('all', rows.length);

  return (
    <div className="esports-ribbon-wrap" data-tour="games">
      <div className="esports-ribbon-head">
        <span>Киберспорт</span>
        <span className="esports-ribbon-total">{rows.length} вилок</span>
      </div>
      <div className="esports-ribbon" role="list" aria-label="Дисциплина киберспорта">
        {ESPORTS_TILES.map((tile) => {
          const active = value === tile.key;
          return (
            <button
              key={tile.key}
              type="button"
              role="listitem"
              data-game={tile.key}
              className={`esports-card ${active ? 'on' : ''}`}
              style={{
                ['--game-from' as string]: tile.from,
                ['--game-to' as string]: tile.to,
                ['--game-pastel' as string]: tile.pastel,
                ['--game-accent' as string]: tile.accent,
              }}
              onClick={() => onChange(active ? 'all' : tile.key)}
              aria-pressed={active}
              title={tile.label}
            >
              <span className="esports-card-art" aria-hidden>
                <span>{tile.glyph}</span>
                <b>{tile.short}</b>
              </span>
              <span className="esports-card-body">
                <b>{tile.label}</b>
                <Count value={counts.get(tile.key) ?? 0} />
              </span>
              {active && <span className="esports-card-check" aria-hidden>✓</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
