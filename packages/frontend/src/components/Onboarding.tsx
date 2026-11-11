import { useEffect, useMemo, useState } from 'react';
import { api, type AuthSession, type AuthUser } from '../api';

interface Venue {
  id: string;
  name: string;
  group: 'prediction' | 'bookmaker';
  supported: boolean;
  color: string;
}

const VENUES: Venue[] = [
  { id: 'polymarket', name: 'Polymarket', group: 'prediction', supported: true, color: '#4a8cff' },
  { id: 'kalshi', name: 'Kalshi', group: 'prediction', supported: true, color: '#8b7bff' },
  { id: 'predict', name: 'Predict', group: 'prediction', supported: false, color: '#2dbd85' },
  { id: 'fonbet', name: 'Fonbet', group: 'bookmaker', supported: true, color: '#f04444' },
  { id: 'pari', name: 'PARI', group: 'bookmaker', supported: true, color: '#35c5a5' },
  { id: 'winline', name: 'Winline', group: 'bookmaker', supported: true, color: '#f28b21' },
  { id: 'olimpbet', name: 'Olimpbet', group: 'bookmaker', supported: true, color: '#f04444' },
  { id: 'cloudbet', name: 'Cloudbet', group: 'bookmaker', supported: true, color: '#9856d9' },
  { id: 'duel', name: 'Duel', group: 'bookmaker', supported: true, color: '#6b7bff' },
  { id: 'betboom', name: 'BetBoom', group: 'bookmaker', supported: true, color: '#ef4b3f' },
  { id: '1win', name: '1win', group: 'bookmaker', supported: true, color: '#f4f4f4' },
  { id: 'melbet', name: 'Melbet', group: 'bookmaker', supported: true, color: '#d19a66' },
  { id: 'zenit', name: 'Zenit', group: 'bookmaker', supported: true, color: '#4d7cff' },
  { id: 'stake', name: 'Stake', group: 'bookmaker', supported: true, color: '#b8a6ff' },
  { id: 'roobet', name: 'Roobet', group: 'bookmaker', supported: true, color: '#f0a13a' },
  { id: 'shuffle', name: 'Shuffle', group: 'bookmaker', supported: true, color: '#9c6cff' },
  { id: 'bcgame', name: 'BC.Game', group: 'bookmaker', supported: true, color: '#45c57c' },
  { id: 'rainbet', name: 'Rainbet', group: 'bookmaker', supported: false, color: '#b6b6b6' },
  { id: '500casino', name: '500 Casino', group: 'bookmaker', supported: true, color: '#ef5e5e' },
  { id: 'csgoroll', name: 'CSGORoll', group: 'bookmaker', supported: false, color: '#4bd47b' },
  { id: 'superbet', name: 'Superbet', group: 'bookmaker', supported: false, color: '#e64d55' },
];

interface Props {
  user: AuthUser;
  onComplete: (session: AuthSession) => void;
}

function VenueMark({ venue }: { venue: Venue }) {
  if (venue.supported) {
    return <img className="onboarding-mark" src={`/venues/${venue.id}.png`} alt="" />;
  }
  return (
    <span className="onboarding-mark onboarding-mark-letter" style={{ color: venue.color }}>
      {venue.name.slice(0, 1)}
    </span>
  );
}

export default function Onboarding({ user, onComplete }: Props) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(user.selectedSources ?? []),
  );
  const [links, setLinks] = useState<Record<string, string>>({});
  const [linksLoading, setLinksLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api.referrals()
      .then((next) => { if (active) setLinks(next); })
      .catch(() => undefined)
      .finally(() => { if (active) setLinksLoading(false); });
    return () => { active = false; };
  }, []);

  const groups = useMemo(() => ({
    prediction: VENUES.filter((venue) => venue.group === 'prediction'),
    bookmaker: VENUES.filter((venue) => venue.group === 'bookmaker'),
  }), []);

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const finish = async (skip = false) => {
    setBusy(true);
    setError(null);
    try {
      onComplete(await api.saveVenues(skip ? [] : [...selected]));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить площадки');
    } finally {
      setBusy(false);
    }
  };

  const section = (title: string, venues: Venue[]) => (
    <section className="onboarding-section">
      <h2>{title}</h2>
      <div className="onboarding-grid">
        {venues.map((venue) => {
          const isSelected = selected.has(venue.id);
          const link = links[venue.id];
          return (
            <article className={`onboarding-card ${isSelected ? 'on' : ''}`} key={venue.id}>
              <div className="onboarding-card-head">
                <VenueMark venue={venue} />
                <div className="onboarding-card-name">
                  <b>{venue.name}</b>
                  {!venue.supported && <small>нет в текущем сканере</small>}
                </div>
                <span className="onboarding-card-mark" aria-hidden>{isSelected ? '✓' : ''}</span>
              </div>
              <div className="onboarding-card-actions">
                <label className="onboarding-check">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggle(venue.id)}
                  />
                  <span>Уже есть аккаунт</span>
                </label>
                {link ? (
                  <a className="btn onboarding-register" href={link} target="_blank" rel="noreferrer">
                    Регистрация ↗
                  </a>
                ) : (
                  <span className="onboarding-link-missing" title="Добавьте ссылку в config/referrals.json">
                    {linksLoading ? 'Проверяю…' : 'ссылка не настроена'}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );

  return (
    <div className="onboarding-shell">
      <header className="onboarding-header">
        <div className="onboarding-brand">
          <span className="brand-mark">◈</span>
          <span className="brand-name">PROJECT<span>756</span></span>
        </div>
        <span className="onboarding-user">{user.username}</span>
      </header>
      <main className="onboarding-main">
        <div className="onboarding-title">
          <p className="onboarding-kicker">Первый вход</p>
          <h1>Выберите свои площадки</h1>
          <p>
            Отметьте, где у вас уже есть аккаунт. Нет аккаунта — зарегистрируйтесь по
            ссылке и отметьте площадку. Сканер будет показывать только выбранные площадки.
          </p>
        </div>

        {section('Биржи прогнозов', groups.prediction)}
        {section('Букмекеры', groups.bookmaker)}

        {error && <div className="auth-error onboarding-error">{error}</div>}

        <div className="onboarding-footer">
          <span className="muted">
            {selected.size > 0
              ? `Выбрано площадок: ${selected.size}`
              : 'Можно пропустить и настроить позже'}
          </span>
          <div className="onboarding-footer-actions">
            <button className="btn" type="button" onClick={() => void finish(true)} disabled={busy}>
              Пропустить
            </button>
            <button className="btn primary" type="button" onClick={() => void finish(false)} disabled={busy}>
              {busy ? 'Сохраняю…' : 'Продолжить'}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
