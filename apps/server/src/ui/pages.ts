// Browser UI for Eevee:
// - /login: Email OTP sign-in (adapted from handlemotion/dorks apps/site/src/components/SignIn.tsx)
// - /: Authenticated single-column settings & delegation console matching Eevee's native macOS Settings UI.

const BASE_CSS = `
  :root {
    --bg: #121213;
    --card-bg: #252526;
    --card-border: rgba(255, 255, 255, 0.08);
    --row-divider: rgba(255, 255, 255, 0.075);
    --row-hover: rgba(255, 255, 255, 0.045);
    --icon-bg: rgba(255, 255, 255, 0.09);
    --btn-bg: rgba(255, 255, 255, 0.115);
    --btn-hover: rgba(255, 255, 255, 0.17);
    --btn-pressed: rgba(255, 255, 255, 0.08);
    --btn-prominent-bg: rgba(255, 255, 255, 0.18);
    --btn-prominent-hover: rgba(255, 255, 255, 0.24);
    --input-bg: rgba(255, 255, 255, 0.08);
    --text: rgba(255, 255, 255, 0.92);
    --muted: rgba(255, 255, 255, 0.55);
    --tertiary: rgba(255, 255, 255, 0.30);
    --ok: #30d158;
    --ok-tint: rgba(48, 209, 88, 0.14);
    --warn: #ff9f0a;
    --warn-tint: rgba(255, 159, 10, 0.14);
    --danger-bg: rgba(255, 69, 58, 0.92);
    --danger-hover: #ff453a;
    --danger-fg: rgba(255, 255, 255, 0.92);
    --err: #ff453a;
    --err-tint: rgba(255, 69, 58, 0.14);
    --radius-card: 12px;
    --radius-ctrl: 7px;
    color-scheme: dark;
  }

  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg: #f1f1f3;
      --card-bg: #ffffff;
      --card-border: rgba(0, 0, 0, 0.075);
      --row-divider: rgba(0, 0, 0, 0.07);
      --row-hover: rgba(0, 0, 0, 0.035);
      --icon-bg: rgba(0, 0, 0, 0.055);
      --btn-bg: rgba(0, 0, 0, 0.065);
      --btn-hover: rgba(0, 0, 0, 0.10);
      --btn-pressed: rgba(0, 0, 0, 0.14);
      --btn-prominent-bg: rgba(0, 0, 0, 0.11);
      --btn-prominent-hover: rgba(0, 0, 0, 0.15);
      --input-bg: rgba(0, 0, 0, 0.05);
      --text: rgba(0, 0, 0, 0.88);
      --muted: rgba(0, 0, 0, 0.52);
      --tertiary: rgba(0, 0, 0, 0.28);
      --ok: #28a745;
      --ok-tint: rgba(52, 199, 89, 0.14);
      --warn: #d97706;
      --warn-tint: rgba(245, 158, 11, 0.14);
      --danger-bg: rgba(255, 59, 48, 0.92);
      --danger-hover: #ff3b30;
      --danger-fg: #ffffff;
      --err: #d70015;
      --err-tint: rgba(255, 59, 48, 0.14);
      color-scheme: light;
    }
  }

  :root[data-theme="light"] {
    --bg: #f1f1f3;
    --card-bg: #ffffff;
    --card-border: rgba(0, 0, 0, 0.075);
    --row-divider: rgba(0, 0, 0, 0.07);
    --row-hover: rgba(0, 0, 0, 0.035);
    --icon-bg: rgba(0, 0, 0, 0.055);
    --btn-bg: rgba(0, 0, 0, 0.065);
    --btn-hover: rgba(0, 0, 0, 0.10);
    --btn-pressed: rgba(0, 0, 0, 0.14);
    --btn-prominent-bg: rgba(0, 0, 0, 0.11);
    --btn-prominent-hover: rgba(0, 0, 0, 0.15);
    --input-bg: rgba(0, 0, 0, 0.05);
    --text: rgba(0, 0, 0, 0.88);
    --muted: rgba(0, 0, 0, 0.52);
    --tertiary: rgba(0, 0, 0, 0.28);
    --ok: #28a745;
    --ok-tint: rgba(52, 199, 89, 0.14);
    --warn: #d97706;
    --warn-tint: rgba(245, 158, 11, 0.14);
    --danger-bg: rgba(255, 59, 48, 0.92);
    --danger-hover: #ff3b30;
    --danger-fg: #ffffff;
    --err: #d70015;
    --err-tint: rgba(255, 59, 48, 0.14);
    color-scheme: light;
  }

  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--text);
    font: 400 13.5px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  button, input, textarea, select { font: inherit; color: inherit; }
  a { color: inherit; text-decoration: none; }
  code {
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    font-size: 12px;
  }

  /* Flat macOS Eevee action button (28px height, 8px horizontal padding, 7px radius) */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 28px;
    padding: 0 8px;
    border-radius: var(--radius-ctrl);
    border: 0;
    background: var(--btn-bg);
    color: var(--text);
    font-size: 13px;
    font-weight: 400;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    user-select: none;
    transition: background-color 140ms ease-out, transform 120ms ease-out, opacity 120ms ease-out;
  }
  .btn:hover:not(:disabled) { background: var(--btn-hover); }
  .btn:active:not(:disabled) { background: var(--btn-pressed); transform: scale(0.97); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }

  .btn.primary {
    background: var(--btn-prominent-bg);
    color: var(--text);
  }
  .btn.primary:hover:not(:disabled) { background: var(--btn-prominent-hover); }

  /* Solid red destructive button matching updated Figma component */
  .btn.danger {
    background: var(--danger-bg);
    color: var(--danger-fg);
  }
  .btn.danger:hover:not(:disabled) { background: var(--danger-hover); }
  .btn.danger:active:not(:disabled) { opacity: 0.85; transform: scale(0.97); }

  .btn.lg {
    height: 36px;
    padding: 0 14px;
    border-radius: 10px;
    font-size: 13.5px;
  }

  /* Flat grey inputs matching SettingsTextField */
  .input, textarea, select {
    width: 100%;
    height: 28px;
    padding: 0 10px;
    border-radius: var(--radius-ctrl);
    border: 1px solid transparent;
    background: var(--input-bg);
    color: var(--text);
    font-size: 13px;
    outline: none;
    transition: border-color 140ms ease-out, background-color 140ms ease-out;
  }
  .input::placeholder, textarea::placeholder { color: var(--muted); }
  .input:focus, textarea:focus, select:focus { border-color: rgba(10, 132, 255, 0.55); }
  textarea {
    height: auto;
    min-height: 76px;
    padding: 10px 12px;
    resize: vertical;
    line-height: 1.45;
  }

  /* Inline macOS popup select (transparent at rest, subtle button fill on hover) */
  .inline-select-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .inline-select {
    appearance: none;
    -webkit-appearance: none;
    width: auto;
    max-width: 240px;
    height: 28px;
    padding: 0 24px 0 8px;
    border: 0;
    border-radius: var(--radius-ctrl);
    background: transparent;
    color: var(--text);
    font-size: 13px;
    text-align: right;
    text-align-last: right;
    cursor: pointer;
    outline: none;
    transition: background-color 140ms ease-out;
  }
  .inline-select:hover { background: var(--btn-bg); }
  .inline-select:focus { border-color: transparent; background: var(--btn-bg); }
  .inline-select-chevron {
    position: absolute;
    right: 7px;
    pointer-events: none;
    color: var(--muted);
    display: inline-flex;
  }

  /* Status capsule pill matching StatusPill */
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 400;
    line-height: 1.15;
    background: var(--icon-bg);
    color: var(--muted);
    white-space: nowrap;
  }
  .pill.connected, .pill.completed, .pill.saved, .pill.online {
    background: var(--ok-tint);
    color: var(--ok);
  }
  .pill.running, .pill.provisioning, .pill.queued, .pill.signing_in {
    background: var(--warn-tint);
    color: var(--warn);
  }
  .pill.failed, .pill.error {
    background: var(--err-tint);
    color: var(--err);
  }

  /* Eevee's signature two-tone speech orb */
  .orb {
    position: relative;
    width: 84px;
    height: 84px;
    border-radius: 999px;
    background: #000000;
    overflow: hidden;
    flex-shrink: 0;
    animation: orb-breathe 5.6s ease-in-out infinite;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) .orb {
      background: radial-gradient(circle at 36% 30%, #fbfaf8 8%, #e9e8ed 92%);
      box-shadow: inset 0 0 0 0.75px rgba(0, 0, 0, 0.08);
    }
  }
  :root[data-theme="light"] .orb {
    background: radial-gradient(circle at 36% 30%, #fbfaf8 8%, #e9e8ed 92%);
    box-shadow: inset 0 0 0 0.75px rgba(0, 0, 0, 0.08);
  }
  .orb-orange {
    position: absolute;
    left: 11px;
    top: 36px;
    width: 62px;
    height: 32px;
    border-radius: 999px;
    background: linear-gradient(180deg, #ff4708 0%, #ffad1a 100%);
    filter: blur(10px);
    opacity: 0.92;
  }
  .orb-cyan {
    position: absolute;
    left: 19px;
    top: 52px;
    width: 46px;
    height: 22px;
    border-radius: 999px;
    background: linear-gradient(180deg, #38c2fa 0%, #c2f7ff 100%);
    filter: blur(8px);
    opacity: 0.95;
  }
  .orb-rim-inner {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    box-shadow:
      inset 0 -3px 6px rgba(102, 219, 255, 0.55),
      inset 0 -6px 10px rgba(255, 115, 15, 0.42);
    pointer-events: none;
  }
  .orb-rim-outer {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    padding: 1.25px;
    background: conic-gradient(
      from 90deg,
      transparent 0%,
      rgba(255, 112, 20, 0.90) 16%,
      rgba(143, 235, 255, 0.95) 26%,
      rgba(255, 112, 20, 0.85) 36%,
      transparent 54%,
      transparent 100%
    );
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    pointer-events: none;
  }
  @keyframes orb-breathe {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.012); }
  }
  @media (prefers-reduced-motion: reduce) {
    .orb { animation: none; }
  }

  .muted { color: var(--muted); }
  .err { color: var(--err); font-size: 12.5px; }
  .ok { color: var(--ok); font-size: 12.5px; }
  [hidden] { display: none !important; }
`;

const ORB_HTML = `<div class="orb" aria-hidden="true"><div class="orb-orange"></div><div class="orb-cyan"></div><div class="orb-rim-inner"></div><div class="orb-rim-outer"></div></div>`;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><clipPath id="c"><circle cx="32" cy="32" r="31"/></clipPath><linearGradient id="o" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#ff4708"/><stop offset="100%" stop-color="#ffad1a"/></linearGradient><linearGradient id="b" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#38c2fa"/><stop offset="100%" stop-color="#c2f7ff"/></linearGradient><linearGradient id="r" x1="0" y1="0" x2="0" y2="1"><stop offset="45%" stop-color="#000" stop-opacity="0"/><stop offset="80%" stop-color="#ff730f" stop-opacity=".75"/><stop offset="100%" stop-color="#8febff" stop-opacity=".95"/></linearGradient><filter id="f1" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="5.5"/></filter><filter id="f2" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="4.5"/></filter></defs><g clip-path="url(#c)"><circle cx="32" cy="32" r="32" fill="#000"/><ellipse cx="32" cy="40" rx="24" ry="12" fill="url(#o)" filter="url(#f1)"/><ellipse cx="32" cy="48" rx="18" ry="8.5" fill="url(#b)" filter="url(#f2)"/></g><circle cx="32" cy="32" r="30.5" fill="none" stroke="url(#r)" stroke-width="2"/></svg>`;
const FAVICON_LINK = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">`;

const CHEVRONS_UP_DOWN_SVG = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 15l5 5 5-5M7 9l5-5 5 5"/></svg>`;

export function loginPage(next: string): string {
  const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINK}
<title>Sign in — Eevee</title>
<style>
${BASE_CSS}
  :root { --ink: #ffffff; }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) { --ink: #000000; }
  }
  :root[data-theme="light"] { --ink: #000000; }

  html, body { height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    padding: 0 20px;
  }
  main {
    position: relative;
    width: min(380px, 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 22px;
    text-align: center;
    transform: translateY(-64px);
  }
  .stage {
    position: relative;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .email-slot {
    position: absolute;
    bottom: calc(100% + 2px);
    left: 0;
    right: 0;
    height: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  form {
    position: relative;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  /* Frameless raw text input — no border, no fill, 17px, grey placeholder, pure black/white typed text */
  .raw-input {
    width: 100%;
    height: auto;
    padding: 4px 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--ink);
    caret-color: var(--ink);
    font-size: 17px;
    font-weight: 400;
    line-height: 1.35;
    text-align: center;
    outline: none;
    transition: opacity 160ms ease-out;
  }
  .raw-input:focus { border-color: transparent; }
  .raw-input::placeholder { color: var(--muted); opacity: 0.72; }
  .raw-input:disabled { opacity: 0.5; }
  .raw-input:-webkit-autofill,
  .raw-input:-webkit-autofill:hover,
  .raw-input:-webkit-autofill:focus {
    -webkit-text-fill-color: var(--ink);
    -webkit-box-shadow: 0 0 0 1000px var(--bg) inset;
    transition: background-color 9999s ease-out;
  }

  /* OTP raw input: optical centering with tabular numerals */
  .raw-input.otp {
    letter-spacing: 0.24em;
    padding-left: 0.24em;
    font-variant-numeric: tabular-nums;
  }

  /* Shrunk 13px email above the OTP input (clickable to edit email) */
  .email-chip {
    background: none;
    border: 0;
    padding: 2px 6px;
    margin: 0;
    font-size: 13px;
    font-weight: 400;
    line-height: 1.35;
    color: var(--muted);
    cursor: pointer;
    border-radius: 6px;
    transition: color 140ms ease-out;
    animation: settle-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .email-chip:hover { color: var(--ink); }

  .otp-enter {
    animation: rise-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  /* Whisper-quiet submit / resend affordance */
  .hint-btn {
    position: absolute;
    top: calc(100% + 10px);
    left: 50%;
    transform: translateX(-50%);
    white-space: nowrap;
    background: none;
    border: 0;
    padding: 4px 8px;
    font-size: 12.5px;
    font-weight: 400;
    color: var(--muted);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 160ms ease-out, color 140ms ease-out;
  }
  .hint-btn.visible {
    opacity: 0.75;
    pointer-events: auto;
  }
  .hint-btn.visible:hover:not(:disabled) {
    opacity: 1;
    color: var(--ink);
  }
  .hint-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .status-line {
    position: absolute;
    top: calc(100% + 40px);
    left: 0;
    right: 0;
    min-height: 18px;
    font-size: 12.5px;
    color: var(--err);
  }
  .status-line.muted { color: var(--muted); }

  @keyframes settle-in {
    from { opacity: 0; transform: translateY(6px) scale(1.12); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  @keyframes rise-in {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .email-chip, .otp-enter { animation: none; }
  }
</style>
</head>
<body>
<main>
  ${ORB_HTML}

  <div class="stage">
    <div class="email-slot">
      <button type="button" class="email-chip" id="back-btn" title="Change email" hidden></button>
    </div>

    <form id="email-form" novalidate>
      <input
        id="email"
        class="raw-input"
        type="email"
        placeholder="you@example.com"
        autocomplete="email"
        autocapitalize="off"
        spellcheck="false"
        autofocus
        required
      >
      <button id="send-btn" class="hint-btn" type="submit" tabindex="-1">Continue ↵</button>
    </form>

    <form id="otp-form" hidden novalidate>
      <input
        id="otp"
        class="raw-input otp otp-enter"
        type="text"
        inputmode="numeric"
        pattern="[0-9]{6}"
        maxlength="6"
        placeholder="000000"
        autocomplete="one-time-code"
        required
      >
      <button type="button" class="hint-btn visible" id="resend-btn" disabled>Resend in 00:30</button>
    </form>
  </div>

  <div id="msg" class="status-line" role="alert"></div>
</main>
<script>
  const savedTheme = localStorage.getItem('eevee.theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
  const NEXT = ${JSON.stringify(safeNext)};
  const emailForm = document.getElementById('email-form');
  const otpForm = document.getElementById('otp-form');
  const emailInput = document.getElementById('email');
  const otpInput = document.getElementById('otp');
  const sendBtn = document.getElementById('send-btn');
  const resendBtn = document.getElementById('resend-btn');
  const backBtn = document.getElementById('back-btn');
  const msgEl = document.getElementById('msg');
  let currentEmail = '';
  let timer = null;
  let wait = 30;
  let busy = false;

  fetch('/v1/auth/session', { credentials: 'include' }).then((r) => {
    if (r.ok) window.location.replace(NEXT);
  }).catch(() => {});

  function setStatus(text, isMuted = false) {
    msgEl.textContent = text || '';
    msgEl.className = 'status-line' + (isMuted ? ' muted' : '');
  }

  function codeValue() { return otpInput.value.replace(/\\D/g, '').slice(0, 6); }

  function syncSendHint() {
    const hasEmail = emailInput.value.trim().length > 0;
    sendBtn.classList.toggle('visible', hasEmail);
  }

  function startCountdown() {
    clearInterval(timer);
    wait = 30;
    resendBtn.disabled = true;
    resendBtn.textContent = 'Resend in 00:30';
    timer = setInterval(() => {
      wait -= 1;
      if (wait <= 0) {
        clearInterval(timer);
        resendBtn.disabled = false;
        resendBtn.textContent = 'Resend code';
      } else {
        resendBtn.textContent = 'Resend in 00:' + String(wait).padStart(2, '0');
      }
    }, 1000);
  }

  async function sendOtp(email) {
    setStatus('');
    const res = await fetch('/api/auth/email-otp/send-verification-otp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, type: 'sign-in' }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.message || 'Could not send sign-in code (' + res.status + ')');
    }
  }

  async function verifyOtp() {
    const otp = codeValue();
    if (otp.length !== 6 || busy) return;
    busy = true;
    otpInput.disabled = true;
    setStatus('Verifying…', true);
    try {
      const res = await fetch('/api/auth/sign-in/email-otp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email: currentEmail, otp }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || 'Invalid or expired code.');
      }
      window.location.replace(NEXT);
    } catch (e) {
      setStatus(e.message || 'Verification failed');
      otpInput.disabled = false;
      otpInput.select();
      otpInput.focus();
    } finally {
      busy = false;
    }
  }

  emailInput.addEventListener('input', () => {
    setStatus('');
    syncSendHint();
  });

  emailForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = emailInput.value.trim();
    if (!email || busy) return;
    busy = true;
    emailInput.disabled = true;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    try {
      await sendOtp(email);
      currentEmail = email;
      backBtn.textContent = currentEmail;
      backBtn.hidden = false;
      emailForm.hidden = true;
      otpForm.hidden = false;
      otpInput.value = '';
      otpInput.disabled = false;
      otpInput.focus();
      startCountdown();
    } catch (err) {
      setStatus(err.message);
      emailInput.disabled = false;
      emailInput.focus();
    } finally {
      busy = false;
      emailInput.disabled = false;
      sendBtn.disabled = false;
      sendBtn.textContent = 'Continue ↵';
    }
  });

  otpForm.addEventListener('submit', (e) => { e.preventDefault(); void verifyOtp(); });

  otpInput.addEventListener('input', () => {
    const digits = codeValue();
    if (otpInput.value !== digits) otpInput.value = digits;
    if (digits.length < 6) setStatus('');
    if (digits.length === 6) void verifyOtp();
  });

  function returnToEmail() {
    clearInterval(timer);
    backBtn.hidden = true;
    otpForm.hidden = true;
    emailForm.hidden = false;
    setStatus('');
    syncSendHint();
    emailInput.focus();
    emailInput.select();
  }

  backBtn.addEventListener('click', returnToEmail);
  otpInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') returnToEmail();
  });

  resendBtn.addEventListener('click', async () => {
    resendBtn.disabled = true;
    setStatus('Sending new code…', true);
    try {
      await sendOtp(currentEmail);
      setStatus('');
      otpInput.value = '';
      otpInput.focus();
      startCountdown();
    } catch (err) {
      setStatus(err.message);
      resendBtn.disabled = false;
    }
  });

  syncSendHint();
</script>
</body>
</html>`;
}

export function dashboardPage(user: { email: string; name: string }): string {
  const displayName = user.name?.trim()
    ? `${user.name.trim().split(/\s+/)[0]}’s Eevee`
    : 'Eevee';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINK}
<title>Eevee</title>
<style>
${BASE_CSS}
  .page {
    min-height: 100vh;
    padding: 48px 16px 72px;
    display: flex;
    justify-content: center;
  }
  .settings-body {
    width: 100%;
    max-width: 450px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  /* Centered Hero matching Figma (16px orb-to-title gap, 4px title-to-subtitle gap) */
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    padding: 12px 0 16px;
    text-align: center;
  }
  .hero-titles {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1px;
  }
  .hero-title {
    margin: 0;
    font-size: 17px;
    font-weight: 400;
    line-height: 1.2;
    color: var(--text);
  }
  .hero-sub {
    margin: 0;
    font-size: 12.5px;
    font-weight: 400;
    line-height: 1.25;
    color: var(--muted);
  }

  /* Section & inset grouped card matching macOS SettingsCard */
  .section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .section-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 4px;
  }
  .section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 400;
    color: var(--muted);
  }
  .card {
    background: var(--card-bg);
    border: 0.75px solid var(--card-border);
    border-radius: var(--radius-card);
    overflow: hidden;
  }

  /* Standard 52px row & flexible row */
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 52px;
    padding: 0 12px;
  }
  .row-flex {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
  }
  .row-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 52px;
    padding: 0 12px;
  }
  .row-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .row-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .row-label {
    font-size: 13.5px;
    font-weight: 400;
    color: var(--text);
    white-space: nowrap;
  }
  .row-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .row-sub {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .divider {
    height: 0.75px;
    background: var(--row-divider);
    width: 100%;
  }

  /* Neutral 28x28 rounded-square row icon badge */
  .icon-badge {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    background: var(--icon-bg);
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  /* Status dot */
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--muted);
    opacity: 0.55;
    flex-shrink: 0;
  }
  .dot.connected, .dot.online {
    background: var(--ok);
    opacity: 1;
  }
  .dot.signing_in {
    background: var(--warn);
    opacity: 1;
  }
  .dot.error {
    background: var(--err);
    opacity: 1;
  }

  /* Sub-panel inside a card (OAuth code input, warnings, task logs) */
  .sub-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 0 12px 12px;
  }
  .sub-panel:empty { display: none; }
  .sub-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  /* Task items inside Tasks card */
  .task-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px;
  }
  .task-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .task-desc {
    font-size: 13.5px;
    color: var(--text);
    line-height: 1.35;
    word-break: break-word;
  }
  .task-meta {
    font-size: 12px;
    color: var(--muted);
  }
  pre.logs {
    margin: 4px 0 0;
    padding: 10px;
    border-radius: 7px;
    background: var(--bg);
    border: 0.75px solid var(--card-border);
    font: 11.5px/1.45 ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    color: var(--text);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 220px;
    overflow: auto;
  }
  .empty-row {
    padding: 16px 12px;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.45;
  }
</style>
</head>
<body>
<div class="page">
  <main class="settings-body">
    <!-- Hero -->
    <header class="hero">
      ${ORB_HTML}
      <div class="hero-titles">
        <h1 class="hero-title">${escapeHtml(displayName)}</h1>
        <p class="hero-sub">${escapeHtml(user.email)}</p>
      </div>
    </header>

    <!-- Connections (Google AI Subscription + Boat.dev OAuth) -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Connections</h2>
      </div>
      <div class="card">
        <div>
          <div class="row">
            <div class="row-left">
              <span class="icon-badge" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.4L20 11l-5.4 2.6L12 19l-2.6-5.4L4 11l5.4-2.6L12 3z"/></svg>
              </span>
              <div class="row-stack">
                <span class="row-label">Google AI (agy)</span>
                <span class="row-sub" id="agy-sub">Use your Google AI subscription</span>
              </div>
            </div>
            <div class="row-right">
              <span class="pill" id="agy-badge">…</span>
              <span id="agy-action"></span>
            </div>
          </div>
          <div id="agy-panel" class="sub-panel"></div>
        </div>

        <div class="divider"></div>

        <div>
          <div class="row">
            <div class="row-left">
              <span class="icon-badge" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 20a2.4 2.4 0 0 0 2 1 2.4 2.4 0 0 0 2-1 2.4 2.4 0 0 1 2-1 2.4 2.4 0 0 1 2 1 2.4 2.4 0 0 0 2 1 2.4 2.4 0 0 0 2-1 2.4 2.4 0 0 1 2-1 2.4 2.4 0 0 1 2 1 2.4 2.4 0 0 0 2 1 2.4 2.4 0 0 0 2-1"/><path d="M4 18l-1-5h18l-2 5"/><path d="M12 13V4l5 5H7"/></svg>
              </span>
              <div class="row-stack">
                <span class="row-label">Boat.dev</span>
                <span class="row-sub">Isolated cloud sandboxes</span>
              </div>
            </div>
            <div class="row-right">
              <span class="pill" id="boat-badge">…</span>
              <span id="boat-action"></span>
            </div>
          </div>
          <div id="boat-panel" class="sub-panel"></div>
        </div>
      </div>
    </section>

    <!-- Delegate a Task -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Delegate a Task</h2>
      </div>
      <form id="task-form" class="card">
        <div class="row-flex">
          <textarea id="task-desc" rows="3" placeholder="What should Eevee’s worker do?" required></textarea>
        </div>
        <div class="divider"></div>
        <div class="row">
          <span class="row-label">Target</span>
          <span class="inline-select-wrap">
            <select id="task-target" class="inline-select">
              <option value="boat">Boat.dev sandbox</option>
              <option value="computer">Connected computer</option>
            </select>
            <span class="inline-select-chevron">${CHEVRONS_UP_DOWN_SVG}</span>
          </span>
        </div>
        <div class="divider"></div>
        <div class="row">
          <span class="row-label">Model</span>
          <div class="row-right">
            <span class="inline-select-wrap">
              <select id="task-model" class="inline-select">
                <option value="">Default agy model</option>
              </select>
              <span class="inline-select-chevron">${CHEVRONS_UP_DOWN_SVG}</span>
            </span>
            <button type="submit" class="btn primary" id="task-submit">Run task</button>
          </div>
        </div>
        <div id="task-msg-wrap" hidden>
          <div class="divider"></div>
          <div class="row-flex"><div id="task-msg" class="err"></div></div>
        </div>
      </form>
    </section>

    <!-- Tasks -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Tasks</h2>
        <button type="button" class="btn" id="refresh-btn">Refresh</button>
      </div>
      <div class="card" id="tasks-list">
        <div class="empty-row">Loading tasks…</div>
      </div>
    </section>

    <!-- Secrets & Overrides -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Secrets &amp; Overrides</h2>
      </div>
      <div class="card">
        <div id="secrets-status">
          <div class="empty-row">Loading secrets…</div>
        </div>
        <div class="divider"></div>
        <form id="secret-form">
          <div class="row">
            <span class="row-label">Key</span>
            <span class="inline-select-wrap">
              <select id="secret-name" class="inline-select">
                <option value="BOAT_SNAPSHOT">BOAT_SNAPSHOT</option>
                <option value="GEMINI_API_KEY">GEMINI_API_KEY</option>
              </select>
              <span class="inline-select-chevron">${CHEVRONS_UP_DOWN_SVG}</span>
            </span>
          </div>
          <div class="divider"></div>
          <div class="row-inline">
            <input id="secret-val" class="input" type="password" placeholder="Paste encrypted secret value…" required>
            <button type="submit" class="btn primary">Save</button>
          </div>
          <div id="secret-msg-wrap" hidden>
            <div class="divider"></div>
            <div class="row-flex"><div id="secret-msg"></div></div>
          </div>
        </form>
      </div>
    </section>

    <!-- Connected Computers -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Connected Computers</h2>
      </div>
      <div class="card" id="computers-list">
        <div class="empty-row">Loading…</div>
      </div>
    </section>

    <!-- Appearance -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Appearance</h2>
      </div>
      <div class="card">
        <div class="row">
          <span class="row-label">Theme</span>
          <span class="inline-select-wrap">
            <select id="theme-select" class="inline-select">
              <option value="system">System</option>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
            <span class="inline-select-chevron">${CHEVRONS_UP_DOWN_SVG}</span>
          </span>
        </div>
      </div>
    </section>

    <!-- Account -->
    <section class="section">
      <div class="card">
        <div class="row">
          <span class="row-label">Account</span>
          <button type="button" class="btn danger" id="signout-btn">Sign out</button>
        </div>
      </div>
    </section>
  </main>
</div>

<script>
  // Theme persistence (matches macOS Appearance -> System / Dark / Light)
  const themeSelect = document.getElementById('theme-select');
  function applyTheme(mode) {
    if (mode === 'light' || mode === 'dark') {
      document.documentElement.setAttribute('data-theme', mode);
      localStorage.setItem('eevee.theme', mode);
    } else {
      document.documentElement.removeAttribute('data-theme');
      localStorage.removeItem('eevee.theme');
    }
    themeSelect.value = mode === 'light' || mode === 'dark' ? mode : 'system';
  }
  applyTheme(localStorage.getItem('eevee.theme') || 'dark');
  themeSelect.addEventListener('change', () => applyTheme(themeSelect.value));

  const api = async (path, init = {}) => {
    const res = await fetch(path, {
      credentials: 'include',
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || 'Request failed (' + res.status + ')');
    return data;
  };

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  document.getElementById('signout-btn').addEventListener('click', async () => {
    await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include' });
    window.location.replace('/login');
  });

  async function loadTasks() {
    const el = document.getElementById('tasks-list');
    try {
      const { tasks } = await api('/v1/tasks');
      if (!tasks.length) {
        el.innerHTML = '<div class="empty-row">No tasks yet. Delegate one above.</div>';
        return;
      }
      el.innerHTML = tasks.map((t, idx) => {
        const out = [t.stdout, t.stderr].filter(Boolean).join('\\n--- stderr ---\\n');
        const active = ['queued','provisioning','running'].includes(t.status);
        return (idx > 0 ? '<div class="divider"></div>' : '') +
          '<div class="task-row">' +
            '<div class="task-head">' +
              '<div class="task-desc">' + esc(t.description) + '</div>' +
              '<span class="pill ' + esc(t.status) + '">' + esc(t.status) + '</span>' +
            '</div>' +
            '<div class="task-meta">' +
              esc(t.target) + (t.sandboxId ? ' · ' + esc(t.sandboxId) : '') + (t.model ? ' · ' + esc(t.model) : '') +
            '</div>' +
            (t.error ? '<div class="err">' + esc(t.error) + '</div>' : '') +
            (out ? '<pre class="logs">' + esc(out) + '</pre>' : '') +
            (active ? '<div><button type="button" class="btn danger" data-cancel="' + esc(t.id) + '">Cancel</button></div>' : '') +
          '</div>';
      }).join('');
      el.querySelectorAll('[data-cancel]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          await api('/v1/tasks/' + encodeURIComponent(btn.dataset.cancel) + '/cancel', { method: 'POST', body: '{}' });
          void loadTasks();
        });
      });
    } catch (e) {
      el.innerHTML = '<div class="empty-row err">' + esc(e.message) + '</div>';
    }
  }

  async function loadAgy() {
    const badge = document.getElementById('agy-badge');
    const action = document.getElementById('agy-action');
    const sub = document.getElementById('agy-sub');
    const panel = document.getElementById('agy-panel');
    const modelSel = document.getElementById('task-model');
    try {
      const st = await api('/v1/antigravity/status');
      const stateLabel = st.connected ? 'Connected' : st.state === 'signing_in' ? 'Signing in' : 'Signed out';
      badge.textContent = stateLabel;
      badge.className = 'pill ' + (st.connected ? 'connected' : st.state);

      if (st.models && st.models.length) {
        const cur = modelSel.value;
        modelSel.innerHTML = '<option value="">Default agy model</option>' +
          st.models.map((m) => '<option value="' + esc(m.model) + '">' + esc(m.name) + '</option>').join('');
        modelSel.value = cur;
      }

      if (st.connected) {
        sub.textContent = (st.models?.length || 0) + ' models available';
        action.innerHTML = '<button type="button" class="btn danger" id="agy-disconnect">Disconnect</button>';
        panel.innerHTML = '';
        document.getElementById('agy-disconnect').onclick = async () => {
          await api('/v1/antigravity', { method: 'DELETE' });
          void loadAgy();
          void loadSecrets();
        };
      } else if (st.state === 'signing_in' && st.url) {
        sub.textContent = 'Complete Google sign-in below';
        action.innerHTML = '<a class="btn primary" href="' + esc(st.url) + '" target="_blank" rel="noopener">Open Google</a>';
        panel.innerHTML =
          '<div class="sub-row">' +
            '<input id="agy-cb" class="input" placeholder="Paste authorization code or callback URL…">' +
            '<button type="button" class="btn primary" id="agy-finish">Finish</button>' +
          '</div>' +
          '<div id="agy-err" class="err"></div>';
        document.getElementById('agy-finish').onclick = async () => {
          const btn = document.getElementById('agy-finish');
          const err = document.getElementById('agy-err');
          btn.disabled = true; err.textContent = '';
          try {
            await api('/v1/antigravity/sign-in/finish', {
              method: 'POST',
              body: JSON.stringify({ url: document.getElementById('agy-cb').value }),
            });
            void loadAgy();
            void loadSecrets();
          } catch (e) {
            err.textContent = e.message;
            btn.disabled = false;
          }
        };
      } else {
        sub.textContent = 'Use your Google AI subscription';
        action.innerHTML = '<button type="button" class="btn" id="agy-start">Sign in</button>';
        panel.innerHTML = (st.error ? '<div class="err">' + esc(st.error) + '</div>' : '') + '<div id="agy-err" class="err"></div>';
        document.getElementById('agy-start').onclick = async () => {
          const btn = document.getElementById('agy-start');
          const err = document.getElementById('agy-err');
          btn.disabled = true; btn.textContent = 'Starting…'; err.textContent = '';
          try {
            await api('/v1/antigravity/sign-in', { method: 'POST', body: '{}' });
            void loadAgy();
          } catch (e) {
            err.textContent = e.message;
            btn.disabled = false; btn.textContent = 'Sign in';
          }
        };
      }
    } catch (e) {
      panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
    }
  }

  async function loadBoat() {
    const badge = document.getElementById('boat-badge');
    const action = document.getElementById('boat-action');
    const panel = document.getElementById('boat-panel');
    const boatErr = new URLSearchParams(window.location.search).get('boat_error');
    try {
      const st = await api('/v1/boat/status');
      badge.textContent = st.connected ? 'Connected' : st.oauthConfigured ? 'Not connected' : 'Setup required';
      badge.className = 'pill ' + (st.connected ? 'connected' : '');
      if (st.connected) {
        action.innerHTML = '<button type="button" class="btn danger" id="boat-disconnect">Disconnect</button>';
        panel.innerHTML = st.lastFailure ? '<div class="err">Last refresh warning: ' + esc(st.lastFailure.reason) + '</div>' : '';
        document.getElementById('boat-disconnect').onclick = async () => {
          await api('/v1/boat', { method: 'DELETE' });
          void loadBoat();
        };
      } else {
        action.innerHTML = '<button type="button" class="btn" id="boat-connect"' + (!st.oauthConfigured ? ' disabled' : '') + '>Connect</button>';
        panel.innerHTML =
          (boatErr ? '<div class="err">Boat sign-in error: ' + esc(boatErr) + '</div>' : '') +
          (st.revoked ? '<div class="err">' + esc(st.revoked.reason) + '</div>' : '') +
          (!st.oauthConfigured ? '<div class="muted" style="font-size:12px">Set BOAT_OAUTH_CLIENT_ID &amp; BOAT_OAUTH_CLIENT_SECRET on the Worker to enable Connect.</div>' : '') +
          '<div id="boat-err" class="err"></div>';
        document.getElementById('boat-connect').onclick = async () => {
          const btn = document.getElementById('boat-connect');
          const err = document.getElementById('boat-err');
          btn.disabled = true; err.textContent = '';
          try {
            const { url } = await api('/v1/boat/connect', { method: 'POST', body: JSON.stringify({ returnTo: '/' }) });
            window.location.href = url;
          } catch (e) {
            err.textContent = e.message;
            btn.disabled = false;
          }
        };
      }
    } catch (e) {
      panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
    }
  }

  async function loadSecrets() {
    const el = document.getElementById('secrets-status');
    try {
      const { secrets } = await api('/v1/secrets');
      const setNames = new Set(secrets.map((s) => s.name));
      const names = ['BOAT_OAUTH', 'BOAT_SNAPSHOT', 'GEMINI_API_KEY', 'ANTIGRAVITY_OAUTH_TOKEN'];
      el.innerHTML = names.map((n, idx) =>
        (idx > 0 ? '<div class="divider"></div>' : '') +
        '<div class="row">' +
          '<code>' + n + '</code>' +
          '<span class="pill ' + (setNames.has(n) ? 'saved' : '') + '">' + (setNames.has(n) ? 'Saved' : 'Not set') + '</span>' +
        '</div>'
      ).join('');
    } catch (e) {
      el.innerHTML = '<div class="empty-row err">' + esc(e.message) + '</div>';
    }
  }

  async function loadComputers() {
    const el = document.getElementById('computers-list');
    try {
      const { computers } = await api('/v1/computers');
      if (!computers.length) {
        el.innerHTML = '<div class="empty-row">No computers connected yet. Register your Mac/Linux sidecar via <code>POST /v1/computers/register</code> with your desktop bearer token.</div>';
        return;
      }
      el.innerHTML = computers.map((c, idx) => {
        const online = Date.now() - c.lastSeenAt < 60000;
        return (idx > 0 ? '<div class="divider"></div>' : '') +
          '<div class="row">' +
            '<div class="row-left">' +
              '<span class="dot ' + (online ? 'online' : '') + '"></span>' +
              '<div class="row-stack">' +
                '<span class="row-label">' + esc(c.name) + '</span>' +
                '<span class="row-sub">' + esc(c.platform) + '</span>' +
              '</div>' +
            '</div>' +
            '<span class="pill ' + (online ? 'online' : '') + '">' + (online ? 'Online' : 'Idle') + '</span>' +
          '</div>';
      }).join('');
    } catch (e) {
      el.innerHTML = '<div class="empty-row err">' + esc(e.message) + '</div>';
    }
  }

  document.getElementById('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wrap = document.getElementById('task-msg-wrap');
    const msg = document.getElementById('task-msg');
    const btn = document.getElementById('task-submit');
    msg.textContent = ''; wrap.hidden = true;
    btn.disabled = true; btn.textContent = 'Starting…';
    try {
      await api('/v1/tasks', {
        method: 'POST',
        body: JSON.stringify({
          description: document.getElementById('task-desc').value,
          target: document.getElementById('task-target').value,
          model: document.getElementById('task-model').value || undefined,
        }),
      });
      document.getElementById('task-desc').value = '';
      void loadTasks();
    } catch (err) {
      msg.textContent = err.message;
      wrap.hidden = false;
    } finally {
      btn.disabled = false; btn.textContent = 'Run task';
    }
  });

  document.getElementById('secret-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wrap = document.getElementById('secret-msg-wrap');
    const msg = document.getElementById('secret-msg');
    msg.className = ''; msg.textContent = ''; wrap.hidden = true;
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({
          name: document.getElementById('secret-name').value,
          value: document.getElementById('secret-val').value,
        }),
      });
      document.getElementById('secret-val').value = '';
      msg.className = 'ok'; msg.textContent = 'Saved.';
      wrap.hidden = false;
      void loadSecrets();
    } catch (err) {
      msg.className = 'err'; msg.textContent = err.message;
      wrap.hidden = false;
    }
  });

  document.getElementById('refresh-btn').addEventListener('click', () => void loadTasks());

  void loadTasks();
  void loadBoat();
  void loadAgy();
  void loadSecrets();
  void loadComputers();
  setInterval(() => void loadTasks(), 5000);
</script>
</body>
</html>`;
}

function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
