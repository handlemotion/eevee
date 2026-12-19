// Browser UI for Eevee:
// - /login: Email OTP sign-in (adapted from handlemotion/dorks apps/site/src/components/SignIn.tsx)
// - /: Authenticated single-column settings & delegation console matching Eevee's native macOS Settings UI.

import { ICON_BOAT_APP, ICON_GEMINI, ICON_GOOGLE } from './brand-icons.js';
import { ICON_CHEVRON_GRABBER_VERTICAL } from './icons.js';
import {
  ICON_APPLE,
  ICON_ELLIPSIS,
  ICON_MACBOOK_FILLED,
  ICON_MOON_FILLED,
  ICON_SUN_FILLED,
  ICON_WINDOWS,
} from './provider-icons.js';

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
  .btn svg { display: block; flex-shrink: 0; }
  .btn.with-icon { padding: 0 10px 0 8px; }
  .btn.with-icon svg { color: var(--muted); }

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
    min-height: 78px;
    padding: 10px 12px;
    border-radius: 8px;
    resize: none;
    line-height: 1.45;
  }

  /* Inline macOS ChoiceMenu (native <select> overlay so OS dropdown never shows a duplicate arrow) */
  .inline-select-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 7px 0 10px;
    border-radius: var(--radius-ctrl);
    color: var(--text);
    font-size: 13px;
    line-height: 1;
    cursor: pointer;
    user-select: none;
    transition: background-color 140ms ease-out;
  }
  .inline-select-wrap:hover { background: var(--btn-bg); }
  .inline-select-wrap:has(.inline-select:focus-visible) {
    background: var(--btn-bg);
    box-shadow: 0 0 0 2px rgba(10, 132, 255, 0.45);
  }
  .inline-select-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    flex-shrink: 0;
  }
  .inline-select-icon svg,
  .inline-select-chevron svg {
    display: block;
  }
  .inline-select-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 210px;
  }
  .inline-select-chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    flex-shrink: 0;
  }
  .inline-select {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    opacity: 0;
    cursor: pointer;
    appearance: none;
    -webkit-appearance: none;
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

  /* Quiet metadata row underneath the OTP input (email · resend) */
  .otp-meta {
    position: absolute;
    top: calc(100% + 14px);
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    white-space: nowrap;
    animation: rise-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .meta-link {
    background: none;
    border: 0;
    padding: 3px 4px;
    margin: 0;
    font-size: 12.5px;
    font-weight: 400;
    line-height: 1.35;
    color: var(--muted);
    cursor: pointer;
    border-radius: 6px;
    transition: color 140ms ease-out, opacity 140ms ease-out;
  }
  .meta-link:hover:not(:disabled) { color: var(--ink); }
  .meta-link:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .meta-sep {
    color: var(--tertiary);
    font-size: 12.5px;
    user-select: none;
  }

  .otp-enter {
    animation: rise-in 220ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  /* Whisper-quiet submit affordance */
  .hint-btn {
    position: absolute;
    top: calc(100% + 14px);
    left: 50%;
    transform: translateX(-50%);
    white-space: nowrap;
    background: none;
    border: 0;
    padding: 3px 8px;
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
    top: calc(100% + 44px);
    left: 0;
    right: 0;
    min-height: 18px;
    font-size: 12.5px;
    color: var(--err);
  }
  .status-line.muted { color: var(--muted); }

  @keyframes rise-in {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .otp-meta, .otp-enter { animation: none; }
  }
</style>
</head>
<body>
<main>
  ${ORB_HTML}

  <div class="stage">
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
      <div class="otp-meta">
        <button type="button" class="meta-link" id="back-btn" title="Change email"></button>
        <span class="meta-sep" aria-hidden="true">·</span>
        <button type="button" class="meta-link" id="resend-btn" disabled>Resend in 00:30</button>
      </div>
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
    gap: 4px;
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

  /* Standard 52px row & 56px two-line row matching Figma */
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    height: 52px;
    padding: 0 12px;
  }
  .row.two-line {
    height: 56px;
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
    height: 52px;
    padding: 0 12px;
  }
  .row-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex: 1;
  }
  .row-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .row-label {
    font-size: 13.5px;
    font-weight: 400;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .row-sub {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .divider {
    height: 1px;
    background: var(--row-divider);
    width: 100%;
  }

  /* 34x34 rounded-square row icon island */
  .icon-badge {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    background: var(--icon-bg);
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    overflow: hidden;
  }
  .icon-badge svg { display: block; width: 16px; height: 16px; }
  .icon-badge-img {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    object-fit: cover;
    display: block;
    flex-shrink: 0;
  }

  /* Status dot */
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--muted);
    opacity: 0.45;
    flex-shrink: 0;
  }
  .dot.connected, .dot.online, .dot.completed {
    background: var(--ok);
    opacity: 1;
  }
  .dot.signing_in, .dot.running, .dot.provisioning, .dot.queued {
    background: var(--warn);
    opacity: 1;
  }
  .dot.error, .dot.failed {
    background: var(--err);
    opacity: 1;
  }

  /* Device row inline title + status dot + subtle badge + overflow icon button */
  .device-title-row {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .device-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 400;
    line-height: 1.25;
    background: var(--icon-bg);
    color: var(--muted);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-ctrl);
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 140ms ease-out, color 140ms ease-out;
  }
  .icon-btn:hover { background: var(--btn-bg); color: var(--text); }
  .icon-btn svg { display: block; }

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

  /* Task items inside Tasks card (56px horizontal row matching Figma MCP row) */
  .task-item {
    display: flex;
    flex-direction: column;
  }
  pre.logs {
    margin: 0;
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
    min-height: 52px;
    display: flex;
    align-items: center;
    padding: 12px;
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.45;
  }
  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 38px 20px;
    text-align: center;
  }
  .empty-state-label {
    margin: 0;
    font-size: 13px;
    font-weight: 400;
    color: var(--muted);
  }
  /* Dormant / powered-off smaller Eevee orb for empty states */
  .orb-dormant {
    position: relative;
    width: 44px;
    height: 44px;
    border-radius: 999px;
    background: #141416;
    overflow: hidden;
    flex-shrink: 0;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.09);
  }
  .orb-dormant-glow {
    position: absolute;
    left: 6px;
    top: 22px;
    width: 32px;
    height: 18px;
    border-radius: 999px;
    background: linear-gradient(180deg, rgba(160, 160, 168, 0.28) 0%, rgba(210, 210, 218, 0.42) 100%);
    filter: blur(6px);
  }
  .orb-dormant-rim {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    box-shadow: inset 0 -2px 5px rgba(255, 255, 255, 0.16);
    pointer-events: none;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) .orb-dormant {
      background: radial-gradient(circle at 36% 30%, #ececef 10%, #d8d8de 92%);
      box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.08);
    }
    :root:not([data-theme="dark"]) .orb-dormant-glow {
      background: linear-gradient(180deg, rgba(120, 120, 130, 0.18) 0%, rgba(150, 150, 160, 0.30) 100%);
    }
  }
  :root[data-theme="light"] .orb-dormant {
    background: radial-gradient(circle at 36% 30%, #ececef 10%, #d8d8de 92%);
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.08);
  }
  :root[data-theme="light"] .orb-dormant-glow {
    background: linear-gradient(180deg, rgba(120, 120, 130, 0.18) 0%, rgba(150, 150, 160, 0.30) 100%);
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

    <!-- Primary Connections & API Key (matches Figma top 3-row card) -->
    <section class="section">
      <div class="card">
        <div>
          <div class="row two-line">
            <div class="row-left">
              <span class="icon-badge" aria-hidden="true">
                ${ICON_GOOGLE}
              </span>
              <div class="row-stack">
                <div class="device-title-row">
                  <span class="row-label">Google AI (agy)</span>
                  <span class="dot" id="agy-dot" aria-hidden="true"></span>
                </div>
                <span class="row-sub" id="agy-sub">Use your Google AI subscription</span>
              </div>
            </div>
            <div class="row-right">
              <span id="agy-action"></span>
            </div>
          </div>
          <div id="agy-panel" class="sub-panel"></div>
        </div>

        <div class="divider"></div>

        <div>
          <div class="row two-line">
            <div class="row-left">
              ${ICON_BOAT_APP}
              <div class="row-stack">
                <div class="device-title-row">
                  <span class="row-label">Boat.dev</span>
                  <span class="dot" id="boat-dot" aria-hidden="true"></span>
                </div>
                <span class="row-sub">Isolated cloud sandboxes</span>
              </div>
            </div>
            <div class="row-right">
              <span id="boat-action"></span>
            </div>
          </div>
          <div id="boat-panel" class="sub-panel"></div>
        </div>

        <div class="divider"></div>

        <div>
          <div class="row">
            <div class="row-left">
              <span class="icon-badge" aria-hidden="true">
                ${ICON_GEMINI}
              </span>
              <div class="device-title-row">
                <span class="row-label">Gemini API Key</span>
                <span class="dot" id="gemini-key-dot" aria-hidden="true"></span>
              </div>
            </div>
            <div class="row-right">
              <button type="button" class="btn" id="gemini-key-toggle">Manage</button>
            </div>
          </div>
          <form id="gemini-key-form" hidden>
            <div class="divider"></div>
            <div class="row-inline">
              <input id="gemini-key-val" class="input" type="password" placeholder="Paste Gemini API key…" required>
              <button type="submit" class="btn primary" id="gemini-key-save">Save</button>
              <button type="button" class="btn danger" id="gemini-key-clear" hidden>Remove</button>
            </div>
            <div id="gemini-key-msg-wrap" class="sub-panel" hidden>
              <div id="gemini-key-msg"></div>
            </div>
          </form>
        </div>
      </div>
    </section>

    <!-- Signed-in Devices -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">Signed in</h2>
      </div>
      <div class="card" id="computers-list">
        <div class="empty-row">Loading…</div>
      </div>
    </section>

    <!-- General (Theme & Account merged to avoid single-row orphan cards) -->
    <section class="section">
      <div class="section-header">
        <h2 class="section-title">General</h2>
      </div>
      <div class="card">
        <div class="row">
          <span class="row-label">Theme</span>
          <span class="inline-select-wrap">
            <span class="inline-select-icon" id="theme-icon">${ICON_MOON_FILLED}</span>
            <span class="inline-select-label" id="theme-select-label">Dark</span>
            <span class="inline-select-chevron">${ICON_CHEVRON_GRABBER_VERTICAL}</span>
            <select id="theme-select" class="inline-select" aria-label="Theme">
              <option value="system">System</option>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
          </span>
        </div>
        <div class="divider"></div>
        <div class="row">
          <span class="row-label">Account</span>
          <button type="button" class="btn danger" id="signout-btn">Sign out</button>
        </div>
      </div>
    </section>
  </main>
</div>

<script>
  // Sync ChoiceMenu labels with their underlying native <select>
  function syncSelectLabel(selectId, labelId) {
    const sel = document.getElementById(selectId);
    const lbl = document.getElementById(labelId);
    if (!sel || !lbl) return;
    const opt = sel.options[sel.selectedIndex];
    lbl.textContent = opt ? opt.textContent : '';
  }

  // Theme persistence (matches macOS Appearance -> System / Dark / Light)
  const THEME_ICONS = {
    dark: ${JSON.stringify(ICON_MOON_FILLED)},
    light: ${JSON.stringify(ICON_SUN_FILLED)},
    system: ${JSON.stringify(ICON_MACBOOK_FILLED)},
  };
  const DEVICE_ICONS = {
    apple: ${JSON.stringify(ICON_APPLE)},
    windows: ${JSON.stringify(ICON_WINDOWS)},
    fallback: ${JSON.stringify(ICON_MACBOOK_FILLED)},
    ellipsis: ${JSON.stringify(ICON_ELLIPSIS)},
  };
  const themeSelect = document.getElementById('theme-select');
  const themeIcon = document.getElementById('theme-icon');
  function applyTheme(mode) {
    const resolved = mode === 'light' || mode === 'dark' ? mode : 'system';
    if (resolved === 'light' || resolved === 'dark') {
      document.documentElement.setAttribute('data-theme', resolved);
      localStorage.setItem('eevee.theme', resolved);
    } else {
      document.documentElement.removeAttribute('data-theme');
      localStorage.removeItem('eevee.theme');
    }
    themeSelect.value = resolved;
    if (themeIcon) themeIcon.innerHTML = THEME_ICONS[resolved];
    syncSelectLabel('theme-select', 'theme-select-label');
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

  async function loadAgy() {
    const dot = document.getElementById('agy-dot');
    const action = document.getElementById('agy-action');
    const sub = document.getElementById('agy-sub');
    const panel = document.getElementById('agy-panel');
    try {
      const st = await api('/v1/antigravity/status');
      dot.className = 'dot ' + (st.connected ? 'connected' : st.state || '');
      dot.title = st.connected ? 'Connected' : st.state === 'signing_in' ? 'Signing in' : 'Signed out';

      if (st.connected) {
        sub.textContent = (st.models?.length || 0) + ' models available';
        action.innerHTML = '<button type="button" class="btn danger" id="agy-disconnect">Disconnect</button>';
        panel.innerHTML = '';
        document.getElementById('agy-disconnect').onclick = async () => {
          await api('/v1/antigravity', { method: 'DELETE' });
          void loadAgy();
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
          } catch (e) {
            err.textContent = e.message;
            btn.disabled = false;
          }
        };
      } else {
        sub.textContent = 'Use your Google AI subscription';
        action.innerHTML = '<button type="button" class="btn" id="agy-start">Sign in</button>';
        panel.innerHTML = st.error ? '<div class="err">' + esc(st.error) + '</div>' : '';
        document.getElementById('agy-start').onclick = async () => {
          const btn = document.getElementById('agy-start');
          btn.disabled = true; btn.textContent = 'Starting…'; panel.innerHTML = '';
          try {
            await api('/v1/antigravity/sign-in', { method: 'POST', body: '{}' });
            void loadAgy();
          } catch (e) {
            panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
            btn.disabled = false; btn.textContent = 'Sign in';
          }
        };
      }
    } catch (e) {
      panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
    }
  }

  async function loadBoat() {
    const dot = document.getElementById('boat-dot');
    const action = document.getElementById('boat-action');
    const panel = document.getElementById('boat-panel');
    const boatErr = new URLSearchParams(window.location.search).get('boat_error');
    try {
      const st = await api('/v1/boat/status');
      dot.className = 'dot ' + (st.connected ? 'connected' : '');
      dot.title = st.connected ? 'Connected' : st.oauthConfigured ? 'Not connected' : 'Setup required';
      if (st.connected) {
        action.innerHTML = '<button type="button" class="btn danger" id="boat-disconnect">Disconnect</button>';
        panel.innerHTML = st.lastFailure ? '<div class="err">Last refresh warning: ' + esc(st.lastFailure.reason) + '</div>' : '';
        document.getElementById('boat-disconnect').onclick = async () => {
          await api('/v1/boat', { method: 'DELETE' });
          void loadBoat();
        };
      } else {
        action.innerHTML = '<button type="button" class="btn" id="boat-connect"' + (!st.oauthConfigured ? ' disabled' : '') + '>Connect</button>';
        const errs = [
          boatErr ? '<div class="err">Boat sign-in error: ' + esc(boatErr) + '</div>' : '',
          st.revoked ? '<div class="err">' + esc(st.revoked.reason) + '</div>' : '',
        ].filter(Boolean);
        panel.innerHTML = errs.join('');
        document.getElementById('boat-connect').onclick = async () => {
          const btn = document.getElementById('boat-connect');
          btn.disabled = true; panel.innerHTML = '';
          try {
            const { url } = await api('/v1/boat/connect', { method: 'POST', body: JSON.stringify({ returnTo: '/' }) });
            window.location.href = url;
          } catch (e) {
            panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
            btn.disabled = false;
          }
        };
      }
    } catch (e) {
      panel.innerHTML = '<div class="err">' + esc(e.message) + '</div>';
    }
  }

  const geminiKeyForm = document.getElementById('gemini-key-form');
  const geminiKeyToggle = document.getElementById('gemini-key-toggle');
  const geminiKeyDot = document.getElementById('gemini-key-dot');
  const geminiKeyClear = document.getElementById('gemini-key-clear');
  const geminiKeyInput = document.getElementById('gemini-key-val');
  const geminiKeyMsgWrap = document.getElementById('gemini-key-msg-wrap');
  const geminiKeyMsg = document.getElementById('gemini-key-msg');

  geminiKeyToggle.addEventListener('click', () => {
    const opening = geminiKeyForm.hidden;
    geminiKeyForm.hidden = !opening;
    geminiKeyToggle.textContent = opening ? 'Done' : 'Manage';
    geminiKeyMsgWrap.hidden = true;
    if (opening) geminiKeyInput.focus();
  });

  async function loadGeminiKey() {
    try {
      const { secrets } = await api('/v1/secrets');
      const hasKey = secrets.some((s) => s.name === 'GEMINI_API_KEY');
      geminiKeyDot.className = 'dot ' + (hasKey ? 'connected' : '');
      geminiKeyDot.title = hasKey ? 'Saved' : 'Not set';
      geminiKeyClear.hidden = !hasKey;
    } catch {
      // Ignore transient errors
    }
  }

  geminiKeyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    geminiKeyMsg.textContent = ''; geminiKeyMsgWrap.hidden = true;
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({ name: 'GEMINI_API_KEY', value: geminiKeyInput.value }),
      });
      geminiKeyInput.value = '';
      geminiKeyForm.hidden = true;
      geminiKeyToggle.textContent = 'Manage';
      void loadGeminiKey();
    } catch (err) {
      geminiKeyMsg.className = 'err'; geminiKeyMsg.textContent = err.message;
      geminiKeyMsgWrap.hidden = false;
    }
  });

  geminiKeyClear.addEventListener('click', async () => {
    geminiKeyMsg.textContent = ''; geminiKeyMsgWrap.hidden = true;
    try {
      await api('/v1/secrets/GEMINI_API_KEY', { method: 'DELETE' });
      geminiKeyForm.hidden = true;
      geminiKeyToggle.textContent = 'Manage';
      void loadGeminiKey();
    } catch (err) {
      geminiKeyMsg.className = 'err'; geminiKeyMsg.textContent = err.message;
      geminiKeyMsgWrap.hidden = false;
    }
  });

  function deviceProvider(platform) {
    const p = String(platform || '').toLowerCase();
    if (p.includes('darwin') || p.includes('mac')) {
      const arch = p.includes('arm64') ? 'Apple Silicon' : p.includes('x64') ? 'Intel' : '';
      return { icon: DEVICE_ICONS.apple, label: arch ? 'macOS · ' + arch : 'macOS' };
    }
    if (p.includes('win')) {
      return { icon: DEVICE_ICONS.windows, label: 'Windows' };
    }
    if (p.includes('linux')) {
      return { icon: DEVICE_ICONS.fallback, label: 'Linux' };
    }
    return { icon: DEVICE_ICONS.fallback, label: platform || 'Desktop' };
  }

  function formatLastSeen(ts) {
    if (!ts) return 'Offline';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'Active now';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return Math.floor(hrs / 24) + 'd ago';
  }

  async function loadComputers() {
    const el = document.getElementById('computers-list');
    try {
      const { computers } = await api('/v1/computers');
      if (!computers.length) {
        el.innerHTML =
          '<div class="empty-state">' +
            '<div class="orb-dormant" aria-hidden="true"><div class="orb-dormant-glow"></div><div class="orb-dormant-rim"></div></div>' +
            '<p class="empty-state-label">No devices signed in</p>' +
          '</div>';
        return;
      }
      el.innerHTML = computers.map((c, idx) => {
        const online = Date.now() - c.lastSeenAt < 60000;
        const provider = deviceProvider(c.platform);
        const sub = [provider.label, formatLastSeen(c.lastSeenAt)].filter(Boolean).join(' · ');
        return (idx > 0 ? '<div class="divider"></div>' : '') +
          '<div class="row two-line">' +
            '<div class="row-left">' +
              '<span class="icon-badge" aria-hidden="true">' + provider.icon + '</span>' +
              '<div class="row-stack">' +
                '<div class="device-title-row">' +
                  '<span class="row-label">' + esc(c.name) + '</span>' +
                  '<span class="dot ' + (online ? 'online' : '') + '" title="' + (online ? 'Online' : 'Offline') + '" aria-hidden="true"></span>' +
                '</div>' +
                '<span class="row-sub">' + esc(sub) + '</span>' +
              '</div>' +
            '</div>' +
            '<button type="button" class="icon-btn" title="Copy device ID" data-copy-id="' + esc(c.id) + '" aria-label="Device options">' + DEVICE_ICONS.ellipsis + '</button>' +
          '</div>';
      }).join('');
      el.querySelectorAll('[data-copy-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.copyId || '';
          if (navigator.clipboard && id) navigator.clipboard.writeText(id).catch(() => {});
          btn.title = 'Copied ID';
          setTimeout(() => { btn.title = 'Copy device ID'; }, 1500);
        });
      });
    } catch (e) {
      el.innerHTML = '<div class="empty-row err">' + esc(e.message) + '</div>';
    }
  }

  void loadBoat();
  void loadAgy();
  void loadGeminiKey();
  void loadComputers();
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
