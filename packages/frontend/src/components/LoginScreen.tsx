import { useState } from 'react';
import { login, type AuthSession } from '../api';

interface Props {
  onLogin: (session: AuthSession) => void;
}

export default function LoginScreen({ onLogin }: Props) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onLogin(await login(username.trim(), password));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось войти');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <form className="auth-card" onSubmit={(event) => void submit(event)}>
        <div className="auth-brand">
          <span className="brand-mark">◈</span>
          <span className="brand-name">PROJECT<span>756</span></span>
        </div>
        <p className="auth-kicker">Закрытый киберспортивный сканер</p>
        <h1>Вход</h1>
        <p className="auth-hint">
          Аккаунт выдаёт администратор. После входа доступны только чтение вилок,
          событий и котировок.
        </p>

        <label className="auth-field">
          <span>Логин</span>
          <input
            className="input"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
            autoFocus
          />
        </label>
        <label className="auth-field">
          <span>Пароль</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>

        {error && <div className="auth-error">{error}</div>}

        <button className="btn primary auth-submit" type="submit" disabled={busy}>
          {busy ? 'Проверяю…' : 'Войти'}
        </button>
      </form>
    </div>
  );
}
