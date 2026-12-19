import { useEffect, useRef, useState } from 'react';
import { EeveeOrb } from '../components/Orb.js';
import { notify } from '../components/Toast.js';

export function LoginPage({
  nextPath,
  onSignedIn,
}: {
  nextPath: string;
  onSignedIn: () => void;
}) {
  const [step, setStep] = useState<'email' | 'otp'>('email');
  const [email, setEmail] = useState('');
  const [currentEmail, setCurrentEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [wait, setWait] = useState(30);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ text: string; muted: boolean }>({ text: '', muted: false });

  const emailRef = useRef<HTMLInputElement>(null);
  const otpRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = 'Sign in — Eevee';
  }, []);

  useEffect(() => {
    if (step !== 'otp' || wait <= 0) return;
    const id = window.setInterval(() => {
      setWait((w) => (w <= 1 ? 0 : w - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [step, wait]);

  async function sendOtp(targetEmail: string) {
    setStatus({ text: '', muted: false });
    const res = await fetch('/api/auth/email-otp/send-verification-otp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email: targetEmail, type: 'sign-in' }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(data.message || `Could not send sign-in code (${res.status})`);
    }
  }

  async function verifyOtp(code: string) {
    if (code.length !== 6 || busy) return;
    setBusy(true);
    setStatus({ text: 'Verifying…', muted: true });
    try {
      const res = await fetch('/api/auth/sign-in/email-otp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: currentEmail, otp: code }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message || 'Invalid or expired code.');
      }
      if (nextPath !== '/') {
        window.location.replace(nextPath);
      } else {
        onSignedIn();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Verification failed';
      setStatus({ text: msg, muted: false });
      notify.error('Verification failed', { description: msg });
      setBusy(false);
      window.setTimeout(() => {
        otpRef.current?.select();
        otpRef.current?.focus();
      }, 0);
    }
  }

  async function handleEmailSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = email.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setSending(true);
    try {
      await sendOtp(trimmed);
      setCurrentEmail(trimmed);
      setOtp('');
      setWait(30);
      setStep('otp');
      window.setTimeout(() => otpRef.current?.focus(), 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not send sign-in code';
      setStatus({ text: msg, muted: false });
      notify.error('Could not send code', { description: msg });
      window.setTimeout(() => emailRef.current?.focus(), 0);
    } finally {
      setBusy(false);
      setSending(false);
    }
  }

  function returnToEmail() {
    setStep('email');
    setStatus({ text: '', muted: false });
    window.setTimeout(() => {
      emailRef.current?.focus();
      emailRef.current?.select();
    }, 0);
  }

  async function handleResend() {
    setWait(30);
    setStatus({ text: 'Sending new code…', muted: true });
    try {
      await sendOtp(currentEmail);
      setStatus({ text: '', muted: false });
      setOtp('');
      otpRef.current?.focus();
    } catch (err) {
      setStatus({ text: err instanceof Error ? err.message : 'Could not resend code', muted: false });
      setWait(0);
    }
  }

  const hasEmail = email.trim().length > 0;

  return (
    <div className="min-h-dvh flex items-center justify-center px-5">
      <main className="relative w-[min(380px,100%)] flex flex-col items-center gap-[22px] text-center -translate-y-16">
        <EeveeOrb />

        <div className="relative w-full flex flex-col items-center">
          {step === 'email' ? (
            <form onSubmit={handleEmailSubmit} noValidate className="relative w-full flex flex-col items-center">
              <input
                ref={emailRef}
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setStatus({ text: '', muted: false });
                }}
                placeholder="you@example.com"
                autoComplete="email"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                disabled={busy}
                required
                className="raw-input w-full py-1 border-0 rounded-none bg-transparent text-[var(--ink)] caret-[var(--ink)] text-[17px] font-normal leading-[1.35] text-center outline-none transition-opacity duration-150 placeholder:text-[var(--muted)] placeholder:opacity-72 disabled:opacity-50"
              />
              <button
                type="submit"
                tabIndex={-1}
                disabled={busy}
                className={`absolute top-[calc(100%+14px)] left-1/2 -translate-x-1/2 whitespace-nowrap bg-transparent border-0 px-2 py-0.5 text-[12.5px] font-normal text-[var(--muted)] cursor-pointer transition-[opacity,color] duration-150 ${
                  hasEmail
                    ? 'opacity-75 pointer-events-auto hover:enabled:opacity-100 hover:enabled:text-[var(--ink)]'
                    : 'opacity-0 pointer-events-none'
                } disabled:opacity-45 disabled:cursor-default`}
              >
                {sending ? 'Sending…' : 'Continue ↵'}
              </button>
            </form>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void verifyOtp(otp);
              }}
              noValidate
              className="relative w-full flex flex-col items-center"
            >
              <input
                ref={otpRef}
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                value={otp}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
                  setOtp(digits);
                  if (digits.length < 6) setStatus({ text: '', muted: false });
                  if (digits.length === 6) void verifyOtp(digits);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') returnToEmail();
                }}
                placeholder="000000"
                autoComplete="one-time-code"
                disabled={busy}
                required
                className="raw-input animate-rise-in w-full py-1 pl-[0.24em] border-0 rounded-none bg-transparent text-[var(--ink)] caret-[var(--ink)] text-[17px] font-normal leading-[1.35] tracking-[0.24em] tabular-nums text-center outline-none transition-opacity duration-150 placeholder:text-[var(--muted)] placeholder:opacity-72 disabled:opacity-50"
              />
              <div className="animate-rise-in absolute top-[calc(100%+14px)] left-0 right-0 flex items-center justify-center gap-1.5 whitespace-nowrap">
                <button
                  type="button"
                  title="Change email"
                  onClick={returnToEmail}
                  className="bg-transparent border-0 px-1 py-0.5 text-[12.5px] font-normal leading-[1.35] text-[var(--muted)] cursor-pointer rounded-[6px] transition-[color,opacity] duration-150 hover:text-[var(--ink)]"
                >
                  {currentEmail}
                </button>
                <span aria-hidden="true" className="text-[var(--tertiary)] text-[12.5px] select-none">
                  ·
                </span>
                <button
                  type="button"
                  disabled={wait > 0}
                  onClick={() => void handleResend()}
                  className="bg-transparent border-0 px-1 py-0.5 text-[12.5px] font-normal leading-[1.35] text-[var(--muted)] cursor-pointer rounded-[6px] transition-[color,opacity] duration-150 tabular-nums hover:enabled:text-[var(--ink)] disabled:opacity-55 disabled:cursor-default"
                >
                  {wait > 0 ? `Resend in 00:${String(wait).padStart(2, '0')}` : 'Resend code'}
                </button>
              </div>
            </form>
          )}
        </div>

        <div
          role="alert"
          className={`absolute top-[calc(100%+44px)] left-0 right-0 min-h-[18px] text-[12.5px] ${
            status.muted ? 'text-[var(--muted)]' : 'text-[var(--err)]'
          }`}
        >
          {status.text}
        </div>
      </main>
    </div>
  );
}
