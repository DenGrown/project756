import type { SourceHealth } from '../api';

export type Tab = 'live' | 'prematch' | 'events' | 'matching' | 'history' | 'sources';

interface Props {
  sources: SourceHealth[];
  activeTab: Tab;
  onNavigate: (tab: Tab) => void;
  onToggleSource: (id: string) => void;
  selectedSources: string[];
  /** Number of profitable/executable combinations, shown as a badge on «Вилки». */
  arbCount: number;
  /** Number of in-play (live) opportunities, shown as a badge on «Лайв». */
  liveCount: number;
}

const NAV = [
  { key: 'prematch', label: 'Прематчи' },
  { key: 'live', label: 'Лайв' },
  { key: 'events', label: 'События' },
  { key: 'matching', label: 'Сопоставления' },
  { key: 'sources', label: 'Источники' },
  { key: 'history', label: 'История' },
] as const;

const ICON: Record<Tab, string> = {
  prematch: '⌁',
  live: '◉',
  events: '▦',
  matching: '⇄',
  sources: '⊞',
  history: '▤',
};

/** Full display names for the nine registered venues. */
const SHORT: Record<string, string> = {
  polymarket: 'Polymarket',
  kalshi: 'Kalshi',
  pinnacle: 'Pinnacle',
  bcgame: 'BC.Game',
  betboom: 'BetBoom',
  melbet: 'Melbet',
  zenit: 'Zenit',
  stake: 'Stake',
  riobet: 'Riobet',
  duel: 'Duel.com',
  roobet: 'Roobet',
  vbet: 'VBet',
};

export default function Sidebar({
  sources,
  activeTab,
  onNavigate,
  onToggleSource,
  selectedSources,
  arbCount,
  liveCount,
}: Props) {
  const connected = sources.filter((s) => s.status === 'connected').length;
  const demo = sources.filter((s) => s.isDemo).length;
  const dead = sources.filter((s) => s.status === 'disconnected').length;

  return (
    <aside className="sidebar">
      <div className="logo">
        <div className="logo-mark">◈</div>
        <div className="logo-text">Project<span>756</span></div>
      </div>

      <div className="side-workspace">◉ <span>Личное пространство</span></div>

      <nav className="nav">
        {NAV.map((item) => (
          <button
            type="button"
            key={item.key}
            className={`nav-item ${activeTab === item.key ? 'active' : ''}`}
            onClick={() => onNavigate(item.key)}
            title={item.label}
            aria-current={activeTab === item.key ? 'page' : undefined}
          >
            <span className="nav-icon">{ICON[item.key]}</span>
            <span className="lbl">{item.label}</span>
            {item.key === 'prematch' && arbCount > 0 && <span className="count badge">{arbCount}</span>}
            {item.key === 'live' && liveCount > 0 && <span className="count badge">{liveCount}</span>}
            {item.key === 'sources' && <span className="count">{sources.length}</span>}
          </button>
        ))}
      </nav>

      <div className="side-section">Площадки <span>{connected}/{sources.length}</span></div>
      <div className="venue-list">
        {sources.map((s) => (
          <button
            type="button"
            key={s.sourceId}
            className={`venue ${selectedSources.includes(s.sourceId) ? 'selected' : ''}`}
            onClick={() => onToggleSource(s.sourceId)}
            aria-pressed={selectedSources.includes(s.sourceId)}
            title={`${s.displayName} — ${s.statusReason}`}
          >
            <span className="venue-mark">{s.displayName.slice(0, 1).toUpperCase()}</span>
            <span className="venue-name">{SHORT[s.sourceId] ?? s.displayName}</span>
            <span className="venue-quotes">{s.quotesLastRun > 0 ? s.quotesLastRun : ''}</span>
            <span className={`dot ${s.status}`} />
          </button>
        ))}
      </div>

      <div className="side-foot">
        <div>live {connected}</div>
        <div>mock {demo}</div>
        <div>off {dead}</div>
      </div>
    </aside>
  );
}
