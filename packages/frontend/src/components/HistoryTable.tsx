import type { ArbitrageOpportunity } from '../api';
import { outcomeDisplayLabel } from './outcomeLabels';

interface Props {
  opportunities: ArbitrageOpportunity[];
  venueLabel: (id: string) => string;
}

/**
 * Price-movement history, derived from the detectedAt / updatedAt stamps that
 * the engine already records for every opportunity.
 */
export default function HistoryTable({ opportunities, venueLabel }: Props) {
  if (opportunities.length === 0) {
    return <div className="empty">История появится после первого цикла обнаружения.</div>;
  }

  const rows = [...opportunities]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 50);

  return (
    <div className="history">
      <div className="history-row h-head">
        <span>Обновлено</span>
        <span>Событие</span>
        <span>ROI</span>
        <span>Комбинация</span>
        <span>Статус</span>
        <span>Источник</span>
      </div>

      {rows.map((opp) => {
        const sources = [...new Set(opp.legs.map((l) => venueLabel(l.sourceId)))].join(' + ');
        return (
          <div className="history-row" key={opp.id}>
            <span className="mono">{new Date(opp.updatedAt).toLocaleTimeString('ru-RU')}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {opp.eventTitle}
            </span>
            <span className={`mono ${(opp.netRoiPercent ?? opp.grossRoiPercent) < 0 ? 'negative' : 'positive'}`}>
              {(opp.netRoiPercent ?? opp.grossRoiPercent).toFixed(2)}%
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {opp.legs.map((l) => outcomeDisplayLabel(l.outcomeLabel)).join(' / ')}
            </span>
            <span className="mono" style={{ color: opp.isPreliminary ? 'var(--amber)' : 'var(--green-dim)' }}>
              {opp.isPreliminary ? 'предв.' : 'проверен'}
            </span>
            <span>{sources}</span>
          </div>
        );
      })}
    </div>
  );
}
