import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { EeveeOrb } from '../components/Orb.js';
import { Button } from '../components/Primitives.js';

const RESEND_AFTER_S = 30;

type SocialProvider = 'google' | 'github' | 'apple';

interface SignInMethods {
  google: boolean;
  github?: boolean;
  appleWeb?: boolean;
  email: boolean;
}

type Step = { kind: 'choose' } | { kind: 'email' } | { kind: 'code'; email: string };

const PROVIDER_NAMES: Record<SocialProvider, string> = {
  google: 'Google',
  github: 'GitHub',
  apple: 'Apple',
};

const OTP_ERRORS: Record<string, string> = {
  INVALID_OTP: "That code isn't right.",
  OTP_EXPIRED: 'That code has expired. Resend a new one.',
  TOO_MANY_ATTEMPTS: 'Too many tries. Resend a new code.',
};

async function fetchSignInMethods(): Promise<SignInMethods> {
  const res = await fetch('/v1/sign-in-methods', { credentials: 'include' });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as SignInMethods;
}

async function sendEmailOtp(email: string): Promise<void> {
  const res = await fetch('/api/auth/email-otp/send-verification-otp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email: email.trim(), type: 'sign-in' }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(data.message || 'Could not send code');
  }
}

async function verifyEmailOtp(email: string, otp: string): Promise<void> {
  const res = await fetch('/api/auth/sign-in/email-otp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email: email.trim(), otp: otp.trim() }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new Error(OTP_ERRORS[data.code ?? ''] ?? (data.message || 'Invalid code'));
  }
}

async function signInSocial(provider: SocialProvider, returnTo: string): Promise<void> {
  const errorUrl = new URL(returnTo);
  errorUrl.searchParams.set('error', provider);
  const res = await fetch('/api/auth/sign-in/social', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      provider,
      callbackURL: returnTo,
      errorCallbackURL: errorUrl.href,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
  if (!res.ok) {
    throw new Error(data.message || `Could not sign in with ${PROVIDER_NAMES[provider]}`);
  }
  if (data.url) {
    window.location.href = data.url;
  }
}

/**
 * Sign-in to Eevee (ported from handlemotion/dorks SignIn.tsx with EeveeOrb):
 * Apple, Google, GitHub, then email (address, then a 6-digit code).
 */
export function LoginPage({
  nextPath,
  onSignedIn,
}: {
  nextPath: string;
  onSignedIn: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [params] = useState(() => new URLSearchParams(window.location.search));

  useEffect(() => {
    const prev = document.title;
    document.title = 'Sign in to Eevee';
    return () => {
      document.title = prev === 'Sign in to Eevee' ? 'Eevee' : prev;
    };
  }, []);

  const handleVerified = useCallback(() => {
    if (nextPath !== '/') {
      window.location.replace(nextPath);
    } else {
      onSignedIn();
    }
  }, [nextPath, onSignedIn]);

  if (step.kind === 'email') {
    return (
      <EmailStep
        onBack={() => setStep({ kind: 'choose' })}
        onSent={(email) => setStep({ kind: 'code', email })}
      />
    );
  }
  if (step.kind === 'code') {
    return (
      <CodeStep
        email={step.email}
        onBack={() => setStep({ kind: 'email' })}
        onVerified={handleVerified}
      />
    );
  }
  return (
    <Choose
      providerError={params.get('error')}
      autoProvider={params.get('provider')}
      onEmail={() => setStep({ kind: 'email' })}
    />
  );
}

function Choose({
  providerError,
  autoProvider,
  onEmail,
}: {
  providerError: string | null;
  /** Picked in the phone app before it opened this page. */
  autoProvider: string | null;
  onEmail: () => void;
}) {
  const [methods, setMethods] = useState<SignInMethods>();
  const [pending, setPending] = useState<SocialProvider | null>(null);
  const [error, setError] = useState(
    providerError
      ? `Could not sign in with ${PROVIDER_NAMES[providerError as SocialProvider] ?? 'Google'}.`
      : '',
  );

  useEffect(() => {
    fetchSignInMethods().then(setMethods, () => setMethods({ google: false, github: false, appleWeb: false, email: true }));
  }, []);

  const social = (provider: SocialProvider) => {
    setPending(provider);
    setError('');
    const back = new URL(window.location.href);
    back.searchParams.delete('error');
    back.searchParams.delete('provider');
    signInSocial(provider, back.href).catch((e: Error) => {
      setPending(null);
      setError(e.message);
    });
  };

  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || providerError || !autoProvider || !Object.hasOwn(PROVIDER_NAMES, autoProvider)) return;
    autoStarted.current = true;
    social(autoProvider as SocialProvider);
  });

  return (
    <Layout
      title="Sign in to Eevee"
      footer={
        <>
          By continuing, you agree to our
          <br />
          Terms of Service and Privacy Policy.
        </>
      }
    >
      {error ? <ErrorText>{error}</ErrorText> : null}
      <Button
        variant="outline"
        size="lg"
        disabled={!!pending || methods?.appleWeb !== true}
        onClick={() => social('apple')}
      >
        <Lead>{pending === 'apple' ? <Spinner /> : <AppleMark />}</Lead>
        Continue with Apple
      </Button>
      <Button
        variant="outline"
        size="lg"
        disabled={!!pending || methods?.google !== true}
        onClick={() => social('google')}
      >
        <Lead>{pending === 'google' ? <Spinner /> : <GoogleMark />}</Lead>
        Continue with Google
      </Button>
      <Button
        variant="outline"
        size="lg"
        disabled={!!pending || methods?.github !== true}
        onClick={() => social('github')}
      >
        <Lead>{pending === 'github' ? <Spinner /> : <GithubMark />}</Lead>
        Continue with GitHub
      </Button>
      <Button
        variant="outline"
        size="lg"
        disabled={!!pending || methods?.email === false}
        onClick={onEmail}
      >
        <Lead>
          <MailMark />
        </Lead>
        Continue with email
      </Button>
    </Layout>
  );
}

function EmailStep({
  onBack,
  onSent,
}: {
  onBack: () => void;
  onSent: (email: string) => void;
}) {
  const [email, setEmail] = useState('');
  const send = useAction(sendEmailOtp);
  const valid = /^\S+@\S+\.\S+$/.test(email.trim());

  const submit = () => {
    const address = email.trim();
    if (valid && !send.isPending) {
      void send.run(address).then((ok) => ok && onSent(address));
    }
  };

  return (
    <Layout title="Continue with email" back={<BackPill onClick={onBack}>Back</BackPill>}>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="sr-only" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          type="email"
          placeholder="you@example.com"
          autoComplete="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          disabled={send.isPending}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={`${FIELD} h-11 w-full rounded-full px-4 text-sm placeholder:text-[var(--muted)]`}
        />
        {send.error ? <ErrorText>{send.error}</ErrorText> : null}
        <Button type="submit" variant="ink" size="lg" disabled={!valid || send.isPending}>
          {send.isPending ? (
            <Lead>
              <Spinner />
            </Lead>
          ) : null}
          Continue
        </Button>
      </form>
    </Layout>
  );
}

function CodeStep({
  email,
  onBack,
  onVerified,
}: {
  email: string;
  onBack: () => void;
  onVerified: () => void;
}) {
  const [code, setCode] = useState('');
  const [wait, setWait] = useState(RESEND_AFTER_S);
  const verify = useAction((otp: string) => verifyEmailOtp(email, otp));
  const resend = useAction(() => sendEmailOtp(email));

  useEffect(() => {
    if (wait <= 0) return;
    const t = window.setTimeout(() => setWait((s) => s - 1), 1000);
    return () => window.clearTimeout(t);
  }, [wait]);

  const submit = (value = code) => {
    if (value.length === 6 && !verify.isPending) {
      void verify.run(value).then((ok) => {
        if (ok) onVerified();
      });
    }
  };

  const error = resend.error ?? verify.error;

  return (
    <Layout
      title="Enter code"
      sub={email}
      footer={
        wait > 0 ? (
          <span className="tabular-nums">{`Resend in 00:${String(wait).padStart(2, '0')}`}</span>
        ) : (
          <FooterLink
            disabled={resend.isPending}
            onClick={() => {
              verify.reset();
              void resend.run().then((ok) => {
                if (!ok) return;
                setCode('');
                setWait(RESEND_AFTER_S);
              });
            }}
          >
            Resend code
          </FooterLink>
        )
      }
      back={<BackPill onClick={onBack}>Use another email</BackPill>}
    >
      <CodeBoxes
        value={code}
        invalid={!!verify.error && code.length === 6}
        disabled={verify.isPending}
        onChange={(digits) => {
          setCode(digits);
          verify.reset();
          resend.reset();
          if (digits.length === 6) submit(digits);
        }}
        onSubmit={() => submit()}
      />
      {error ? <ErrorText>{error}</ErrorText> : null}
      <Button
        variant="ink"
        size="lg"
        disabled={code.length < 6 || verify.isPending}
        onClick={() => submit()}
      >
        {verify.isPending ? (
          <Lead>
            <Spinner />
          </Lead>
        ) : null}
        Continue
      </Button>
    </Layout>
  );
}

/** Six boxes over one transparent field: typing, pasting and one-time-code autofill all fill it. */
function CodeBoxes({
  value,
  onChange,
  onSubmit,
  invalid,
  disabled,
}: {
  value: string;
  onChange: (digits: string) => void;
  onSubmit: () => void;
  invalid?: boolean;
  disabled?: boolean;
}) {
  const [focused, setFocused] = useState(true);
  return (
    <div className="relative flex gap-2.5">
      {Array.from({ length: 6 }, (_, i) => {
        const current = focused && (i === value.length || (i === 5 && value.length === 6));
        return (
          <div
            key={i}
            aria-hidden="true"
            className={`${FIELD} flex h-11 flex-1 items-center justify-center rounded-xl text-lg ${
              invalid ? '!border-[var(--auth-err)]' : current ? '!border-[#1d72e8]' : ''
            }`}
          >
            {value[i] ?? ''}
          </div>
        );
      })}
      <input
        aria-label="6-digit code"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        maxLength={6}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        onKeyDown={(e) => e.key === 'Enter' && onSubmit()}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="absolute inset-0 h-full w-full cursor-text bg-transparent text-transparent caret-transparent opacity-[0.011] outline-none"
      />
    </div>
  );
}

/** The fill and hairline of every field (the email input, the code boxes): the outline button's. */
const FIELD =
  'border border-[var(--auth-field-border)] bg-[var(--auth-field-bg)] text-[var(--ink)] outline-none focus:border-[#1d72e8] disabled:opacity-50 transition-colors duration-150';

/** The page: content centred on white/near-black, matching handlemotion/dorks. */
function Screen({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-svh w-full items-center justify-center bg-[var(--auth-bg)] px-6 py-12 text-[var(--ink)]">
      <div className="flex w-full max-w-[360px] flex-col items-stretch">{children}</div>
    </main>
  );
}

/**
 * Every sign-in page, one layout: the Eevee orb and the title (and at most one short line), a 10px stack of controls,
 * one small quiet line under them (the legal line or resend timer), and a small Back pill on the email steps.
 */
function Layout({
  title,
  sub,
  children,
  footer,
  back,
}: {
  title: string;
  sub?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <Screen>
      <div className="flex flex-col items-center gap-5 pb-10 text-center">
        <EeveeOrb size="auth" />
        <div className="flex flex-col gap-1.5">
          <h1 className="m-0 text-2xl leading-8 font-medium tracking-[-0.02em] text-[var(--ink)]">{title}</h1>
          {sub ? <p className="m-0 text-sm text-[var(--muted)]">{sub}</p> : null}
        </div>
      </div>
      {children ? <div className="flex flex-col gap-2.5">{children}</div> : null}
      {footer ? (
        <p className="m-0 pt-6 text-center text-xs leading-[17px] text-[var(--muted)] opacity-85">{footer}</p>
      ) : null}
      {back ? <div className="flex justify-center pt-6">{back}</div> : null}
    </Screen>
  );
}

/** The way back from an email step: a small outline pill. */
function BackPill({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="gap-1 pl-2.5" onClick={onClick}>
      <ChevronLeftMark />
      {children}
    </Button>
  );
}

/** A link-styled action in the footer line. */
function FooterLink({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="cursor-pointer border-0 bg-transparent p-0 text-[var(--muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
    >
      {children}
    </button>
  );
}

/** The glyph at a button's leading edge, so labels in a stack share one centre line. */
function Lead({ children }: { children: ReactNode }) {
  return <span className="absolute top-0 bottom-0 left-4 flex w-4 items-center justify-center">{children}</span>;
}

function Spinner() {
  return (
    <span
      aria-label="Loading"
      role="status"
      className="inline-block size-4 animate-spin rounded-full border-[1.5px] border-current border-t-transparent"
    />
  );
}

function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 text-center text-[13px] leading-[18px] text-[var(--auth-err)]">
      {children}
    </p>
  );
}

function AppleMark() {
  return (
    <svg width="14" height="16" viewBox="0 0 14 17" fill="currentColor" aria-hidden="true">
      <path d="M11.66 8.95c-.02-1.88 1.54-2.79 1.61-2.83-.88-1.29-2.25-1.46-2.73-1.48-1.15-.12-2.27.69-2.86.69-.6 0-1.5-.67-2.47-.65-1.26.02-2.43.74-3.08 1.87-1.33 2.3-.34 5.7.94 7.56.63.91 1.38 1.93 2.36 1.89.95-.04 1.31-.61 2.46-.61 1.14 0 1.47.61 2.46.59 1.02-.02 1.66-.92 2.28-1.84.73-1.05 1.02-2.08 1.04-2.13-.02-.01-1.99-.76-2.01-3.06ZM9.79 3.43c.52-.64.88-1.52.78-2.41-.76.03-1.69.51-2.23 1.14-.48.55-.91 1.46-.8 2.32.85.07 1.72-.43 2.25-1.05Z" />
    </svg>
  );
}

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

function GithubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

function MailMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}

function ChevronLeftMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

/** One async action: `run` resolves true when it succeeded; `error` holds the last failure's message. */
function useAction<A extends unknown[]>(fn: (...args: A) => Promise<void>) {
  const [state, setState] = useState<{ isPending: boolean; error: string | null }>({
    isPending: false,
    error: null,
  });
  const latest = useRef(fn);
  latest.current = fn;
  const run = useCallback(async (...args: A) => {
    setState({ isPending: true, error: null });
    try {
      await latest.current(...args);
      setState({ isPending: false, error: null });
      return true;
    } catch (e) {
      setState({ isPending: false, error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }, []);
  const reset = useCallback(() => setState((s) => (s.error ? { ...s, error: null } : s)), []);
  return { ...state, run, reset };
}
