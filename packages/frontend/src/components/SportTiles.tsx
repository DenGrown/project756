import type { ArbitrageOpportunity } from '../api';
import { SportArt, sportCardStyle } from './SportArt';

export type SportGroup = 'all' | 'esports' | 'sports';

interface Props {
  rows: ArbitrageOpportunity[];
  group: SportGroup;
  onGroup: (group: SportGroup) => void;
  onClear: () => void;
}

/**
 * Only two sport groups, as requested: esports and everything else. The
 * individual discipline cards were too noisy and duplicated the filters below.
 */
export default function SportTiles({ rows, group, onGroup, onClear }: Props) {
  if (rows.length === 0) return null;

  const esports = rows.filter((row) => row.sport === 'esports').length;
  const sports = rows.length - esports;

  const card = (
    key: 'esports' | 'sports',
    label: string,
    count: number,
    art: string,
  ) => {
    const active = group === key;
    return (
      <button
        type="button"
        key={key}
        className={`sport-card sport-card-group ${active ? 'on' : ''}`}
        style={sportCardStyle(art)}
        onClick={() => onGroup(active ? 'all' : key)}
        aria-pressed={active}
        title={`${label}: ${count} сигналов`}
      >
        <span className="sport-card-art" aria-hidden><SportArt sport={art} /></span>
        <span className="sport-card-body">
          <b className="sport-card-name">{label}</b>
          <small className="sport-card-count">{count} сигналов</small>
        </span>
        {active && <span className="sport-card-check" aria-hidden>✓</span>}
      </button>
    );
  };

  return (
    <div className="sport-ribbon-wrap">
      <div className="sport-ribbon-head">
        <span>Виды спорта</span>
        <div className="sport-ribbon-actions">
          <span className="sport-ribbon-hint">{rows.length} сигналов</span>
          <button
            type="button"
            className={`sport-clear ${group === 'all' ? 'on' : ''}`}
            onClick={onClear}
            aria-pressed={group === 'all'}
          >
            Все
          </button>
        </div>
      </div>

      <div className="sport-ribbon sport-ribbon-groups" role="list" aria-label="Группа видов спорта">
        {card('esports', 'Киберспорт', esports, 'esports')}
        {card('sports', 'Спорт', sports, 'soccer')}
      </div>
    </div>
  );
}
