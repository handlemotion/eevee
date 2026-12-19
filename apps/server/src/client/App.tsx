import { useCallback, useEffect, useState } from 'react';
import { Toaster } from 'sonner';
import { type SessionUser } from './api.js';
import { LoginPage } from './pages/LoginPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

function getSafeNext(): string {
  const next = new URLSearchParams(window.location.search).get('next') ?? '/';
  return next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [checked, setChecked] = useState(false);

  const navigate = useCallback((to: string) => {
    window.history.replaceState(null, '', to);
    setPathname(new URL(to, window.location.origin).pathname);
  }, []);

  const checkSession = useCallback(async () => {
    try {
      const res = await fetch('/v1/auth/session', { credentials: 'include' });
      if (res.ok) {
        const data = (await res.json()) as { user: SessionUser };
        setUser(data.user);
        setChecked(true);
        return data.user;
      }
    } catch {
      // Unauthenticated
    }
    setUser(null);
    setChecked(true);
    return null;
  }, []);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    void checkSession().then((authed) => {
      const isLogin = window.location.pathname === '/login' || window.location.pathname === '/signin';
      if (authed && isLogin) {
        const next = getSafeNext();
        if (next !== '/') {
          window.location.replace(next);
        } else {
          navigate('/');
        }
      } else if (!authed && !isLogin) {
        navigate('/login');
      }
    });
  }, [checkSession, navigate]);

  const isLoginRoute = pathname === '/login' || pathname === '/signin';

  let content: React.ReactNode;
  if (isLoginRoute) {
    content = (
      <LoginPage
        nextPath={getSafeNext()}
        onSignedIn={() => {
          void checkSession().then(() => navigate('/'));
        }}
      />
    );
  } else if (!checked || !user) {
    content = <div className="min-h-dvh bg-[var(--bg)]" />;
  } else {
    content = (
      <SettingsPage
        user={user}
        onSignedOut={() => {
          setUser(null);
          navigate('/login');
        }}
      />
    );
  }

  return (
    <>
      {content}
      <Toaster position="bottom-center" gap={8} offset={24} />
    </>
  );
}
