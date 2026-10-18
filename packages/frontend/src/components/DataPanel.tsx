import type { ProcessingRunStats, SourceHealth } from '../api';
import CollapsePanel from './CollapsePanel';

interface Props {
  sources: SourceHealth[];
  lastRun: ProcessingRunStats | null;
  onRunNow: () => void;
  running: boolean;
}

export default function DataPanel({
  sources,
  lastRun,
  onRunNow,
  running,
}: Props) {
  const live = sources.filter((s) => s.status === 'connected');
  const degraded = sources.filter((s) => s.status === 'degraded');
  const demo = sources.filter((s) => s.isDemo);
  const off = sources.filter((s) => s.status === 'disconnected');

  return (
    <CollapsePanel
      title="Сбор данных"
      className="compact-panel"
      hint={
        lastRun
          ? `${lastRun.quotesNormalized} котировок · ${lastRun.eventsMatched} событий · ${(lastRun.durationMs / 1000).toFixed(1)} с`
          : 'ожидание первого цикла'
      }
      right={
        <button className="btn" onClick={onRunNow} disabled={running}>
          {running ? 'Выполняется…' : 'Запустить цикл'}
        </button>
      }
    >
      <div className="field-grid">
        <div className="field">
          <label>Дают котировки</label>
          <div className="input" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="dot connected" />
            {live.length ? live.map((s) => s.displayName).join(', ') : 'нет'}
          </div>
        </div>

        <div className="field">
          <label>Демо</label>
          <div className="input" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="dot mock" />
            {demo.length} демо-книг
          </div>
        </div>

        <div className="field">
          <label>Недоступны</label>
          <div className="input" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="dot degraded" /> {degraded.length} с ошибкой
            <span className="dot disconnected" style={{ marginLeft: 8 }} /> {off.length} отключено
          </div>
        </div>
      </div>

      {lastRun && lastRun.errors.length > 0 && (
        <div className="banner" style={{ marginTop: 10, marginBottom: 0 }}>
          <span>⚠</span>
          <span>{lastRun.errors.join(' · ')}</span>
        </div>
      )}

      {off.length > 0 && (
        <div className="calc-note" style={{ paddingTop: 10 }}>
          Отключены: {off.map((s) => s.displayName).join(', ')}. Причины указаны во вкладке «Источники».
        </div>
      )}
    </CollapsePanel>
  );
}
