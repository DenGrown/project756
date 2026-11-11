import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import LoginScreen from './components/LoginScreen';
import Onboarding from './components/Onboarding';
import { logout, me, type AuthSession } from './api';
import './index.css';

function Root() {
  const [session, setSession] = useState<AuthSession | null | undefined>(undefined);

  useEffect(() => {
    let active = true;
    const expire = () => setSession(null);
    window.addEventListener('p756:unauthorized', expire);
    void me()
      .then((next) => {
        if (active) setSession(next);
      })
      .catch(() => {
        if (active) setSession(null);
      });
    return () => {
      active = false;
      window.removeEventListener('p756:unauthorized', expire);
    };
  }, []);

  if (session === undefined) {
    return (
      <div className="auth-shell">
        <div className="auth-loading">Проверяю сессию…</div>
      </div>
    );
  }

  if (session === null) {
    return <LoginScreen onLogin={setSession} />;
  }

  if (session.user.onboardedAt === null) {
    return <Onboarding user={session.user} onComplete={setSession} />;
  }

  return (
    <App
      user={session.user}
      onLogout={() => {
        void logout().finally(() => setSession(null));
      }}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
