import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import { api, type BootstrapPayload, type SessionUser } from './api.js';
import { MiniOrb } from './components/MiniOrb.js';
import { notify } from './components/Toast.js';
import { EeveeShell } from './pages/EeveeShell.js';
import { toggleResolvedTheme } from './theme.js';

const LoginPage = lazy(() => import('./pages/LoginPage.js').then((m) => ({ default: m.LoginPage })));

function OnePasswordCallback({ onDone }: { onDone: (to: string) => void }) {
  const ranRef = useRef(false);

  useEffect(() => {
    if (ranRef.current) return;
    ranRef.current = true;

    const search = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const error = search.get('error');
    const errorDesc = search.get('error_description');
    const code = search.get('code') ?? '';
    const state = search.get('state') ?? '';
    const baseUrl = search.get('base_url') ?? undefined;
    const integrationKey = hash.get('integration_key') ?? undefined;

    if (error) {
      window.history.replaceState(null, '', window.location.pathname);
      onDone(`/?onepassword_error=${encodeURIComponent(errorDesc || error)}`);
      return;
    }

    void api<{ ok: boolean; returnTo?: string }>('/v1/onepassword/callback', {
      method: 'POST',
      body: JSON.stringify({ code, state, integrationKey, baseUrl }),
    })
      .then((res) => {
        // Clear the #integration_key fragment immediately once persisted on the backend.
        window.history.replaceState(null, '', window.location.pathname);
        notify.success('1Password connected', {
          description: '1Password for Agents is ready for tasks.',
        });
        onDone(res.returnTo && res.returnTo.startsWith('/') ? res.returnTo : '/');
      })
      .catch((err) => {
        window.history.replaceState(null, '', window.location.pathname);
        const msg = err instanceof Error ? err.message : '1Password sign-in failed';
        onDone(`/?onepassword_error=${encodeURIComponent(msg)}`);
      });
  }, [onDone]);

  return (
    <div className="min-h-dvh bg-[var(--bg)] flex items-center justify-center text-[13px] text-[var(--muted)]">
      Connecting 1Password…
    </div>
  );
}

function getSafeNext(): string {
  const next = new URLSearchParams(window.location.search).get('next') ?? '/';
  return next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

export function App() {
  const isDesktop = Boolean((window as unknown as { granola?: unknown }).granola);
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [initialBootstrap, setInitialBootstrap] = useState<BootstrapPayload | null>(null);
  const [checked, setChecked] = useState(isDesktop);

  const navigate = useCallback((to: string) => {
    window.history.replaceState(null, '', to);
    setPathname(new URL(to, window.location.origin).pathname);
  }, []);

  const checkSession = useCallback(async () => {
    try {
      const res = await fetch('/v1/bootstrap?limit=40', { credentials: 'include' });
      if (res.ok) {
        const data = (await res.json()) as BootstrapPayload;
        setUser(data.user);
        setInitialBootstrap(data);
        setChecked(true);
        return data.user;
      }
    } catch {
      // Unauthenticated
    }
    setUser(null);
    setInitialBootstrap(null);
    setChecked(true);
    return null;
  }, []);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== 't') return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('[contenteditable="true"]'))
      ) {
        return;
      }
      event.preventDefault();
      toggleResolvedTheme();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (isDesktop) return;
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
  }, [checkSession, isDesktop, navigate]);

  const isLoginRoute = !isDesktop && (pathname === '/login' || pathname === '/signin');
  const isOnePasswordCallback = !isDesktop && pathname === '/connections/1password/callback';

  let content: React.ReactNode;
  if (isDesktop) {
    content = <EeveeShell user={null} />;
  } else if (isLoginRoute) {
    content = (
      <Suspense fallback={<div className="min-h-dvh bg-[var(--bg)]" />}>
        <LoginPage
          nextPath={getSafeNext()}
          onSignedIn={() => {
            void checkSession().then(() => navigate('/'));
          }}
        />
      </Suspense>
    );
  } else if (!checked || !user) {
    content = (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--canvas-bg)]">
        <div className="animate-pulse">
          <MiniOrb size="sm" />
        </div>
      </div>
    );
  } else if (isOnePasswordCallback) {
    content = <OnePasswordCallback onDone={(to) => navigate(to)} />;
  } else {
    content = (
      <EeveeShell
        user={user}
        initialBootstrap={initialBootstrap}
        onUserUpdated={(next) => setUser(next)}
        onSignedOut={() => {
          setUser(null);
          setInitialBootstrap(null);
          navigate('/login');
        }}
      />
    );
  }

  return (
    <>
      {content}
      <Toaster
        position="bottom-right"
        gap={8}
        offset={24}
        toastOptions={{ style: { width: '100%' } }}
        style={{ '--width': 'min(420px, calc(100vw - 32px))' } as React.CSSProperties}
      />
    </>
  );
}
