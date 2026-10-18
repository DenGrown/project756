import type { ProcessingRunStats } from '../api';

interface Props {
  streaming: boolean;
  running: boolean;
  onRefresh: () => void;
  lastRun: ProcessingRunStats | null;
}

function ago(iso: string | null): string {
  if (!iso) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} с назад`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин назад`;
  return `${Math.floor(seconds / 3600)} ч назад`;
}

export default function TopBar({ streaming, running, onRefresh, lastRun }: Props) {
  return (
    <header className="topbar">
      <div className="crumbs">
        <span>admin</span>
        <span className="sep">/</span>
        <span className="current">Спортивные вилки</span>
      </div>

      <div className="topbar-actions">
        <span className="meta-line" title="Последний цикл сбора">
          {lastRun ? `${ago(lastRun.finishedAt)} · ${(lastRun.durationMs / 1000).toFixed(1)} с` : 'цикл —'}
        </span>

        <span className={`feed-status ${streaming ? 'updating' : ''}`}>
          <span className="dot" />{streaming ? 'Обновление' : 'Данные получены'}
        </span>
        <button className="btn" onClick={onRefresh} disabled={running}>
          {running ? 'Сбор…' : 'Обновить'}
        </button>

        <div className="avatar">OP</div>
      </div>
    </header>
  );
}
