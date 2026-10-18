import type { ProcessingRunStats, SourceHealth } from '../api';

interface Props {
  stats: { quotes: number; events: number } | null;
  lastRun: ProcessingRunStats | null;
  sources: SourceHealth[];
  actualArbs: number;
}

export default function StatsStrip({ stats, lastRun, sources, actualArbs }: Props) {
  const live = sources.filter((s) => s.status === 'connected').length;
  const demo = sources.filter((s) => s.isDemo).length;

  return (
    <div className="stats-strip">
      <div className="stat">
        <span className="k">Событий</span>
        <span className="v">{stats?.events ?? 0}</span>
      </div>
      <div className="stat">
        <span className="k">Котировок</span>
        <span className="v">{stats?.quotes ?? 0}</span>
      </div>
      <div className="stat">
        <span className="k">ROI &gt; 0</span>
        <span className="v green">{actualArbs}</span>
      </div>
      <div className="stat">
        <span className="k">Рынков сравнено</span>
        <span className="v">{lastRun?.marketsCompared ?? 0}</span>
      </div>
      <div className="stat">
        <span className="k">Цикл</span>
        <span className="v">{lastRun ? `${(lastRun.durationMs / 1000).toFixed(1)} с` : '—'}</span>
      </div>
      <div className="stat">
        <span className="k">Live / demo</span>
        <span className="v blue">
          {live} / {demo}
        </span>
      </div>
      <div className="stat">
        <span className="k">На проверку</span>
        <span className="v">{lastRun?.eventsNeedingReview ?? 0}</span>
      </div>
    </div>
  );
}
