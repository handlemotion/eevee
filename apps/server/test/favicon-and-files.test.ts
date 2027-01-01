import assert from 'node:assert/strict';
import test from 'node:test';
import { describeChatFile, faviconCandidates, faviconPath } from '@eevee/shared';
import {
  DEFAULT_DESKTOP_API_ORIGIN,
  getApiOrigin,
  resetDesktopApiOriginForTest,
  resolveApiUrl,
  subscribeApiOrigin,
} from '../src/client/api.js';
import { faviconResponse } from '../src/favicon.js';

test('a logo missing on www or a subdomain is found on the parent site', async () => {
  const asked: string[] = [];
  const service = (async (url: string) => {
    const domain = new URL(url).searchParams.get('domain')!;
    asked.push(domain);
    return new Response('png', { status: domain === 'segiagua.cdmx.gob.mx' ? 200 : 404, headers: { 'content-type': 'image/png' } });
  }) as unknown as typeof fetch;
  assert.equal((await faviconResponse('www.segiagua.cdmx.gob.mx', service)).status, 200);
  assert.deepEqual(asked, ['www.segiagua.cdmx.gob.mx', 'segiagua.cdmx.gob.mx']);
  assert.equal((await faviconResponse('nothing.example.com', service)).status, 404);
});

test('a logo is never borrowed from a registry or a shared host', () => {
  assert.deepEqual(faviconCandidates('www.shop.co.uk'), ['www.shop.co.uk', 'shop.co.uk']);
  assert.deepEqual(faviconCandidates('shop.vercel.app'), ['shop.vercel.app']);
  assert.equal(faviconPath('https://www.cinemex.com/pay?x=1'), '/v1/favicon/www.cinemex.com');
  assert.equal(faviconPath('http://localhost:3000'), null);
  assert.equal(faviconPath('http://127.0.0.1'), null);
});

test('documents get a page and a readable type; other files do not', () => {
  assert.deepEqual(describeChatFile({ title: 'Notes.md', mimeType: 'text/plain', sizeBytes: 2048 }), { title: 'Notes', meta: 'MD · 2 KB', page: 'neutral', archive: false });
  assert.equal(describeChatFile({ title: 'Receipt: 5/2026', mimeType: 'text/plain' }).meta, 'TXT');
  assert.equal(describeChatFile({ title: 'Contract.docx', mimeType: 'application/octet-stream' }).page, 'blue');
  assert.deepEqual(describeChatFile({ title: 'Photos.zip', mimeType: 'application/zip' }), { title: 'Photos', meta: 'ZIP', page: null, archive: true });
});

test('favicon URLs stay relative on web and resolve to the backend origin on desktop', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  try {
    resetDesktopApiOriginForTest();
    (globalThis as { window?: unknown }).window = { location: { protocol: 'https:' } };
    assert.equal(getApiOrigin(), '');
    assert.equal(resolveApiUrl(faviconPath('https://linear.app')!), '/v1/favicon/linear.app');

    // Bundled desktop UI on file:// immediately resolves against the default production origin
    // before bootstrap completes, then switches when bootstrap or settings report a custom backend.
    resetDesktopApiOriginForTest();
    let settingsListener: ((settings: { backendUrl?: string }) => void) | undefined;
    let resolveBoot!: (value: { settings?: { backendUrl?: string } }) => void;
    const bootPromise = new Promise<{ settings?: { backendUrl?: string } }>((resolve) => {
      resolveBoot = resolve;
    });
    (globalThis as { window?: unknown }).window = {
      location: { protocol: 'file:' },
      granola: {
        apiFetch: async () => ({ ok: true, status: 200, bodyText: '{}' }),
        bootstrap: () => bootPromise,
        onSettingsChanged: (handler: (settings: { backendUrl?: string }) => void) => {
          settingsListener = handler;
          return () => {};
        },
      },
    };
    let notifications = 0;
    const unsub = subscribeApiOrigin(() => {
      notifications += 1;
    });
    assert.equal(getApiOrigin(), DEFAULT_DESKTOP_API_ORIGIN);
    assert.equal(resolveApiUrl(faviconPath('https://linear.app')!), `${DEFAULT_DESKTOP_API_ORIGIN}/v1/favicon/linear.app`);

    resolveBoot({ settings: { backendUrl: 'http://127.0.0.1:5173/' } });
    await bootPromise;
    await Promise.resolve();
    assert.equal(getApiOrigin(), 'http://127.0.0.1:5173');
    assert.equal(resolveApiUrl(faviconPath('https://linear.app')!), 'http://127.0.0.1:5173/v1/favicon/linear.app');
    assert.equal(notifications, 1);

    settingsListener?.({ backendUrl: 'https://staging.eevee.work/custom' });
    assert.equal(getApiOrigin(), 'https://staging.eevee.work');
    assert.equal(notifications, 2);
    unsub();
  } finally {
    resetDesktopApiOriginForTest();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});
