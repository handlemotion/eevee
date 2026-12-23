import { api } from '../api.js';

const MOBILE_DEVICE_ID_KEY = 'eevee.mobileDeviceId';
const MOBILE_HEARTBEAT_INTERVAL_MS = 45_000;

export interface MobileDeviceDescriptor {
  platform: string;
  defaultName: string;
}

/**
 * Detects whether the current browser/PWA is running on a mobile OS (iPhone, iPad, or Android).
 * Desktop browsers return `null` so web tabs on macOS/Windows don't create duplicate devices
 * alongside Eevee Desktop.
 */
export function detectMobileDevice(
  nav: {
    userAgent?: string;
    maxTouchPoints?: number;
    standalone?: boolean;
  } | undefined = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { standalone?: boolean })
    : undefined,
  win: {
    matchMedia?: (query: string) => { matches: boolean };
  } | undefined = typeof window !== 'undefined' ? window : undefined,
): MobileDeviceDescriptor | null {
  if (!nav?.userAgent) return null;
  const ua = nav.userAgent;
  const standalone = Boolean(
    nav.standalone === true || win?.matchMedia?.('(display-mode: standalone)')?.matches,
  );
  const suffix = standalone ? '-pwa' : '';

  if (/iPhone|iPod/i.test(ua)) {
    return { platform: `ios${suffix}`, defaultName: 'iPhone' };
  }
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && (nav.maxTouchPoints ?? 0) > 1)) {
    return { platform: `ipados${suffix}`, defaultName: 'iPad' };
  }
  if (/Android/i.test(ua)) {
    return { platform: `android${suffix}`, defaultName: 'Android' };
  }
  return null;
}

function getOrCreateMobileDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(MOBILE_DEVICE_ID_KEY)?.trim();
    if (existing) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `mobile-${crypto.randomUUID()}`
        : `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(MOBILE_DEVICE_ID_KEY, generated);
    return generated;
  } catch {
    return `mobile-${Date.now().toString(36)}`;
  }
}

/**
 * Registers the current iOS/iPadOS/Android web app or installed PWA with `/v1/computers/register`
 * and keeps `last_seen_at` fresh while active in the foreground.
 */
export function startMobileDeviceHeartbeat(): () => void {
  const descriptor = detectMobileDevice();
  if (!descriptor) return () => {};

  const deviceId = getOrCreateMobileDeviceId();
  let stopped = false;

  const ping = () => {
    if (stopped) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void api('/v1/computers/register', {
      method: 'POST',
      body: JSON.stringify({
        id: deviceId,
        name: descriptor.defaultName,
        platform: descriptor.platform,
        capabilities: ['voice', 'mobile'],
      }),
    }).catch(() => {});
  };

  ping();
  const intervalId = window.setInterval(ping, MOBILE_HEARTBEAT_INTERVAL_MS);
  const onVisibility = () => {
    if (document.visibilityState === 'visible') ping();
  };
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    stopped = true;
    window.clearInterval(intervalId);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
