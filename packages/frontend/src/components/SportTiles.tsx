import type { ArbitrageOpportunity } from '../api';

interface Props {
  /** Rows the tiles count, before the sport filter is applied. */
  rows: ArbitrageOpportunity[];
  selected: string[];
  onToggle: (sport: string) => void;
}

const LABELS: Record<string, string> = {
  esports: 'Киберспорт',
  soccer: 'Футбол',
  basketball: 'Баскетбол',
  tennis: 'Теннис',
  'ice-hockey': 'Хоккей',
  baseball: 'Бейсбол',
  volleyball: 'Волейбол',
  'american-football': 'Амер. футбол',
  'mixed-martial-arts': 'MMA',
  handball: 'Гандбол',
  cricket: 'Крикет',
  rugby: 'Регби',
  darts: 'Дартс',
  boxing: 'Бокс',
  snooker: 'Снукер',
  futsal: 'Футзал',
  badminton: 'Бадминтон',
  waterpolo: 'Водное поло',
};

const ICONS: Record<string, string> = {
  esports: '🎮',
  soccer: '⚽',
  basketball: '🏀',
  tennis: '🎾',
  'ice-hockey': '🏒',
  baseball: '⚾',
  volleyball: '🏐',
  'american-football': '🏈',
  'mixed-martial-arts': '🥊',
  handball: '🤾',
  cricket: '🏏',
  rugby: '🏉',
  darts: '🎯',
  boxing: '🥊',
  snooker: '🎱',
  futsal: '⚽',
  badminton: '🏸',
  waterpolo: '🤽',
};

/**
 * Sport tiles with live signal counts, like the reference scanner. Clicking a
 * tile is the same as selecting the sport chip in the filter panel.
 */
export default function SportTiles({ rows, selected, onToggle }: Props) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.sport, (counts.get(row.sport) ?? 0) + 1);
  const tiles = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (tiles.length === 0) return null;

  return (
    <div className="sport-tiles">
      {tiles.map(([sport, count]) => (
        <button
          type="button"
          key={sport}
          className={`sport-tile ${selected.includes(sport) ? 'on' : ''}`}
          onClick={() => onToggle(sport)}
          aria-pressed={selected.includes(sport)}
        >
          <span className="tile-icon" aria-hidden>{ICONS[sport] ?? '◆'}</span>
          <span className="tile-name">{LABELS[sport] ?? sport}</span>
          <span className="tile-count">{count} сигналов</span>
        </button>
      ))}
    </div>
  );
}
