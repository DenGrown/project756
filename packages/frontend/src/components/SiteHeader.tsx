import { useEffect, useState } from 'react';
import type { AuthUser, DisplayCurrency, ProcessingRunStats, UsdRubRate } from '../api';
import type { Tab } from './Sidebar';

interface Props {
  tab: Tab;
  onNavigate: (tab: Tab) => void;
  streaming: boolean;
  lastRun: ProcessingRunStats | null;
  arbCount: number;
  liveCount: number;
  usdRub: number | null;
  rateInfo: UsdRubRate | null;
  displayCurrency: DisplayCurrency;
  onCurrency: (currency: DisplayCurrency) => void;
  user: AuthUser;
  onLogout: () => void;
  bankroll: number;
  onBankroll: (value: number) => void;
  soundEnabled: boolean;
  onSound: () => void;
  theme: 'dark' | 'light';
  onTheme: () => void;
  /** Restart the product tour from this visible header control. */
  onTour: () => void;
}

function ago(iso: string | null): string {
  if (!iso) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} с назад`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} мин назад`;
  return `${Math.floor(seconds / 3600)} ч назад`;
}

const NAV: Array<{ key: Tab; label: string }> = [
  { key: 'prematch', label: 'ПРЕМАТЧИ' },
  { key: 'live', label: 'ЛАЙВ' },
  { key: 'events', label: 'СОБЫТИЯ' },
  { key: 'matching', label: 'СОПОСТАВЛЕНИЯ' },
];

/**
 * Top shell, laid out like the reference scanner: brand, mode switch, currency,
 * live status and one row of tabs. The old left sidebar carried the venue list;
 * venues now live in the Источники tab and as filter chips.
 */
export default function SiteHeader({
  tab,
  onNavigate,
  streaming,
  lastRun,
  arbCount,
  liveCount,
  usdRub,
  rateInfo,
  displayCurrency,
  onCurrency,
  user,
  onLogout,
  bankroll,
  onBankroll,
  soundEnabled,
  onSound,
  theme,
  onTheme,
  onTour,
}: Props) {
  const [bankrollText, setBankrollText] = useState(String(bankroll));

  useEffect(() => {
    setBankrollText(String(bankroll));
  }, [bankroll]);

  const commitBankroll = () => {
    const parsed = Number(bankrollText);
    if (Number.isFinite(parsed)) onBankroll(parsed);
    else setBankrollText(String(bankroll));
  };

  return (
    <header className="site-header">
      <div className="header-top">
        <div className="brand">
          <span className="brand-mark">◈</span>
          <span className="brand-name">PROJECT<span>756</span></span>
        </div>

        <div className="header-spacer" />

        <div
          className="currency-chip"
          title={
            rateInfo
              ? `USD/RUB ${usdRub?.toFixed(2) ?? '—'} · ${rateInfo.provider}${rateInfo.stale ? ' · устарел' : ''} · ${rateInfo.note}`
              : 'Курс USD/RUB временно недоступен'
          }
        >
          <button
            type="button"
            className={`currency-btn ${displayCurrency === 'USD' ? 'on' : ''}`}
            onClick={() => onCurrency('USD')}
            aria-pressed={displayCurrency === 'USD'}
            title="Показывать итоговые суммы в USD"
          >
            USD
          </button>
          <span className="currency-slash">/</span>
          <button
            type="button"
            className={`currency-btn ${displayCurrency === 'RUB' ? 'on' : ''}`}
            onClick={() => onCurrency('RUB')}
            aria-pressed={displayCurrency === 'RUB'}
            title="Показывать итоговые суммы в RUB по текущему курсу"
          >
            RUB
          </button>
          <span className="currency-rate">{usdRub === null ? '—' : `${usdRub.toFixed(2)} ₽`}</span>
        </div>

        <label className="bankroll-chip" title="Общий банк для распределения ставок; минимум $100">
          <span>Банк $</span>
          <input
            type="number"
            min={100}
            step={100}
            inputMode="numeric"
            value={bankrollText}
            onChange={(event) => {
              const next = event.target.value;
              setBankrollText(next);
              const parsed = Number(next);
              if (Number.isFinite(parsed) && parsed >= 100) onBankroll(parsed);
            }}
            onBlur={commitBankroll}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur();
              }
            }}
            aria-label="Общий банк в долларах"
          />
        </label>

        <div className="header-settings" data-tour="header-settings">
          <button
            type="button"
            className="header-icon-btn"
            onClick={onTour}
            aria-label="Запустить обучение"
            title="Обучение — пройти тур ещё раз"
          >
            ?
          </button>
          <button
            type="button"
            className={`header-icon-btn ${soundEnabled ? 'on' : ''}`}
            onClick={onSound}
            aria-pressed={soundEnabled}
            title={soundEnabled ? 'Выключить звук новых вилок' : 'Включить звук новых вилок'}
          >
            {soundEnabled ? '🔔' : '🔕'}
          </button>
          <button
            type="button"
            className="header-icon-btn"
            onClick={onTheme}
            title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
            aria-label={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
          >
            {theme === 'dark' ? '☀' : '☾'}
          </button>
        </div>

        <span className={`feed-status ${streaming ? 'updating' : ''}`} title="Поток данных">
          <span className="dot" />
          {streaming ? 'обновление' : 'данные'}
        </span>

        <div className="user-chip">
          <span className="user-name" title={user.role === 'admin' ? 'Администратор' : 'Пользователь'}>
            {user.username}
          </span>
          <button type="button" className="user-logout" onClick={onLogout}>
            Выйти
          </button>
        </div>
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
            {item.key === 'prematch' && arbCount > 0 && (
              <span className="tab-count" title="Вилок по текущим фильтрам и поиску">{arbCount}</span>
            )}
            {item.key === 'live' && liveCount > 0 && (
              <span className="tab-count" title="Лайв-вилок по текущим фильтрам и поиску">{liveCount}</span>
            )}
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
