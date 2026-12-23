import assert from 'node:assert/strict';
import test from 'node:test';
import { inferDeviceKind } from '@eevee/shared';
import { detectMobileDevice } from '../src/client/lib/mobile-device.js';

test('inferDeviceKind classifies mobile, tv, and computer platforms', () => {
  assert.equal(inferDeviceKind('ios'), 'mobile');
  assert.equal(inferDeviceKind('ios-pwa'), 'mobile');
  assert.equal(inferDeviceKind('ipados-pwa'), 'mobile');
  assert.equal(inferDeviceKind('android'), 'mobile');
  assert.equal(inferDeviceKind('android-pwa'), 'mobile');
  assert.equal(inferDeviceKind('webos'), 'tv');
  assert.equal(inferDeviceKind('darwin-arm64'), 'computer');
  assert.equal(inferDeviceKind('win32'), 'computer');
  assert.equal(inferDeviceKind('linux-vps'), 'computer');
});

test('detectMobileDevice identifies iPhone, iPad, and Android and ignores desktop browsers', () => {
  const iphoneUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1';
  assert.deepEqual(detectMobileDevice({ userAgent: iphoneUa, standalone: true }, {}), {
    platform: 'ios-pwa',
    defaultName: 'iPhone',
  });
  assert.deepEqual(detectMobileDevice({ userAgent: iphoneUa, standalone: false }, {}), {
    platform: 'ios',
    defaultName: 'iPhone',
  });

  const ipadDesktopUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15';
  assert.deepEqual(
    detectMobileDevice(
      { userAgent: ipadDesktopUa, maxTouchPoints: 5 },
      { matchMedia: () => ({ matches: true }) },
    ),
    { platform: 'ipados-pwa', defaultName: 'iPad' },
  );

  const androidUa =
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36';
  assert.deepEqual(
    detectMobileDevice({ userAgent: androidUa }, { matchMedia: () => ({ matches: false }) }),
    { platform: 'android', defaultName: 'Android' },
  );

  const macDesktopUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
  assert.equal(detectMobileDevice({ userAgent: macDesktopUa, maxTouchPoints: 0 }, {}), null);
});
