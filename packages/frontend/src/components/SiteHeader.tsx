import type { ProcessingRunStats } from '../api';
import type { Tab } from './Sidebar';

export type Mode = 'novice' | 'pro';

interface Props {
  tab: Tab;
  onNavigate: (tab: Tab) => void;
  mode: Mode;
  onMode: (mode: Mode) => void;
  streaming: boolean;
  running: boolean;
  onRefresh: () => void;
  lastRun: ProcessingRunStats | null;
  arbCount: number;
  liveCount: number;
  sourceCount: number;
}

function ago(iso: string | null): string {
  if (!iso) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} с назад`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин назад`;
  return `${Math.floor(seconds / 3600)} ч назад`;
}

const NAV: Array<{ key: Tab; label: string }> = [
  { key: 'prematch', label: 'ВИЛКИ' },
  { key: 'live', label: 'ЛАЙВ' },
  { key: 'events', label: 'СОБЫТИЯ' },
  { key: 'matching', label: 'СОПОСТАВЛЕНИЯ' },
  { key: 'history', label: 'ИСТОРИЯ' },
  { key: 'sources', label: 'ИСТОЧНИКИ' },
];

/**
 * Top shell, laid out like the reference scanner: brand, mode switch, currency,
 * live status and one row of tabs. The old left sidebar carried the venue list;
 * venues now live in the Источники tab and as filter chips.
 */
export default function SiteHeader({
  tab,
  onNavigate,
  mode,
  onMode,
  streaming,
  running,
  onRefresh,
  lastRun,
  arbCount,
  liveCount,
  sourceCount,
}: Props) {
  return (
    <header className="site-header">
      <div className="header-top">
        <div className="brand">
          <span className="brand-mark">◈</span>
          <span className="brand-name">PROJECT<span>756</span></span>
        </div>

        <div className="mode-switch" role="group" aria-label="Режим">
          <button
            type="button"
            className={`mode-btn ${mode === 'novice' ? 'on' : ''}`}
            onClick={() => onMode('novice')}
            aria-pressed={mode === 'novice'}
            title="Только плюсовые вилки, без диагностики"
          >
            Новичок
          </button>
          <button
            type="button"
            className={`mode-btn ${mode === 'pro' ? 'on' : ''}`}
            onClick={() => onMode('pro')}
            aria-pressed={mode === 'pro'}
            title="Диагностические строки и отрицательный ROI"
          >
            Pro
          </button>
        </div>

        <div className="header-spacer" />

        <span className="currency-chip" title="Отображение сумм. Курс ЦБ недоступен на этом канале.">
          <b>USD</b><span className="muted">/RUB —</span>
        </span>

        <span className={`feed-status ${streaming ? 'updating' : ''}`} title="Поток данных">
          <span className="dot" />
          {streaming ? 'обновление' : 'данные'}
        </span>

        <button className="btn primary" onClick={onRefresh} disabled={running}>
          {running ? 'Сбор…' : 'Обновить'}
        </button>
      </div>

      <nav className="site-nav" aria-label="Основная навигация">
        {NAV.map((item) => (
          <button
            type="button"
            key={item.key}
            className={`nav-tab ${tab === item.key ? 'on' : ''}`}
            onClick={() => onNavigate(item.key)}
            aria-current={tab === item.key ? 'page' : undefined}
          >
            {item.label}
            {item.key === 'prematch' && arbCount > 0 && <span className="tab-count">{arbCount}</span>}
            {item.key === 'live' && liveCount > 0 && <span className="tab-count">{liveCount}</span>}
            {item.key === 'sources' && <span className="tab-count">{sourceCount}</span>}
          </button>
        ))}
        <span className="header-spacer" />
        <span className="cycle-note" title="Последний цикл сбора">
          {lastRun ? `${ago(lastRun.finishedAt)} · ${(lastRun.durationMs / 1000).toFixed(1)} с` : 'цикл —'}
        </span>
      </nav>
    </header>
  );
}
