import assert from 'node:assert/strict';
import test from 'node:test';
import { describeChatFile, faviconCandidates, faviconPath } from '@eevee/shared';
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
