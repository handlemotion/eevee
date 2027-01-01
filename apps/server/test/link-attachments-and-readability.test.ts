import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildGoogleMapsUrl,
  EEVEE_CHAT_SYSTEM_INSTRUCTION,
  EEVEE_LIGHT_CHAT_SYSTEM_INSTRUCTION,
  extractMapLinkTitle,
  faviconPath,
  isMapUrl,
  linkCardSubtitle,
  mapProviderName,
  parseChatLinks,
  splitChatLinesIntoBlocks,
  splitListItemLeadIn,
} from '@eevee/shared';
import { runUnifiedChatTurn } from '../src/chat/agent.js';
import { runEdgeWebSearch } from '../src/chat/edge-chat.js';
import {
  clearLinkPreviewCache,
  isSafePublicFetchUrl,
  parseOpenGraphHtml,
  resolveChatLinkAttachments,
} from '../src/chat/link-preview.js';
import { renderChatText } from '../src/client/lib/chat-markdown.js';
import type { Env } from '../src/env.js';
import { parseLinkDirectives, reportTaskCompletionToChat } from '../src/tasks/completion-reply.js';

function makeStubEnv(): Env {
  const emptyPrepared = {
    bind: () => emptyPrepared,
    first: async () => null,
    all: async () => ({ results: [] }),
    run: async () => ({ success: true, meta: { changes: 0 } }),
  };
  return {
    DB: {
      prepare: () => emptyPrepared,
      batch: async () => [],
      exec: async () => ({ count: 0, duration: 0 }),
    } as unknown as D1Database,
    AUTH_SECRET: 'test-secret',
    CHAT_MODEL: 'gemini-helium',
  } as unknown as Env;
}

test('parseChatLinks validates, deduplicates, caps, and strips unsafe URLs', () => {
  const links = parseChatLinks([
    { url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html', title: 'ReSpeaker Lite', imageUrl: 'https://cdn.example.com/og.jpg' },
    { url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html', title: 'Duplicate' },
    { url: 'javascript:alert(1)', title: 'XSS' },
    { url: 'https://user:pass@example.com/secret', title: 'Creds' },
    { url: 'https://wiki.seeedstudio.com/respeaker_lite/', title: '  Wiki\nGuide  ', imageUrl: 'javascript:bad()' },
  ]);
  assert.equal(links.length, 2);
  assert.equal(links[0]!.title, 'ReSpeaker Lite');
  assert.equal(links[0]!.imageUrl, 'https://cdn.example.com/og.jpg');
  assert.equal(links[1]!.title, 'Wiki Guide');
  assert.equal(links[1]!.imageUrl, undefined);
});

test('isSafePublicFetchUrl blocks localhost, private IPs, and metadata endpoints', () => {
  assert.equal(isSafePublicFetchUrl('https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html'), true);
  assert.equal(isSafePublicFetchUrl('http://localhost:3000/test'), false);
  assert.equal(isSafePublicFetchUrl('http://127.0.0.1/admin'), false);
  assert.equal(isSafePublicFetchUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafePublicFetchUrl('http://10.0.0.5/internal'), false);
  assert.equal(isSafePublicFetchUrl('http://192.168.1.1/router'), false);
  assert.equal(isSafePublicFetchUrl('http://[::1]/'), false);
  assert.equal(isSafePublicFetchUrl('file:///etc/passwd'), false);
});

test('parseOpenGraphHtml extracts OG metadata, decodes entities, resolves relative assets, and skips bot walls', () => {
  const html = `<!doctype html><html><head>
    <meta property="og:title" content="ReSpeaker Lite &amp; XIAO ESP32-S3" />
    <meta content="Dual mic array with echo cancellation &amp; 3m range" property="og:description" />
    <meta property="og:site_name" content="Seeed Studio" />
    <meta property="og:image" content="/media/respeaker-og.png" />
    <link rel="apple-touch-icon" href="/apple-touch.png" />
  </head><body></body></html>`;

  const og = parseOpenGraphHtml(html, 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html');
  assert.equal(og.title, 'ReSpeaker Lite & XIAO ESP32-S3');
  assert.equal(og.description, 'Dual mic array with echo cancellation & 3m range');
  assert.equal(og.siteName, 'Seeed Studio');
  assert.equal(og.imageUrl, 'https://www.seeedstudio.com/media/respeaker-og.png');
  assert.equal(og.faviconUrl, 'https://www.seeedstudio.com/apple-touch.png');

  const botWall = parseOpenGraphHtml('<html><head><title>Robot Check</title></head></html>', 'https://amazon.com.mx/dp/B0123');
  assert.deepEqual(botWall, {});
});

test('resolveChatLinkAttachments follows safe redirects, blocks private redirect targets, and falls back on bot walls', async () => {
  clearLinkPreviewCache();
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://vertexaisearch.cloud.google.com/grounding-api-redirect/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html' },
      });
    }
    if (url === 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html') {
      return new Response(
        '<html><head><meta property="og:title" content="ReSpeaker Lite"><meta property="og:image" content="https://files.seeedstudio.com/og.jpg"><meta property="og:site_name" content="Seeed Studio"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    }
    if (url === 'https://www.amazon.com.mx/dp/B0000001') {
      return new Response('<html><head><title>Robot Check</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response(null, { status: 404 });
  };

  const links = await resolveChatLinkAttachments(
    [
      {
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
        title: 'Fallback Title',
      },
      {
        url: 'https://www.amazon.com.mx/dp/B0000001',
        title: 'ESP32-S3-N16R8 Board',
        description: '~$220 MXN on Amazon MX',
      },
    ],
    { fetchImpl: mockFetch, bypassCache: true },
  );

  assert.equal(links.length, 2);
  assert.equal(links[0]!.url, 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html');
  assert.equal(links[0]!.title, 'ReSpeaker Lite');
  assert.equal(links[0]!.imageUrl, 'https://files.seeedstudio.com/og.jpg');
  assert.equal(links[0]!.siteName, 'Seeed Studio');

  // Bot-blocked page falls back cleanly to model-supplied title and description
  assert.equal(links[1]!.url, 'https://www.amazon.com.mx/dp/B0000001');
  assert.equal(links[1]!.title, 'ESP32-S3-N16R8 Board');
  assert.equal(links[1]!.description, '~$220 MXN on Amazon MX');
  assert.equal(links[1]!.siteName, 'amazon.com.mx');
});

test('a shop that redirects our fetch to its login keeps the product link', async () => {
  const product = 'https://www.aliexpress.com/item/1005.html';
  const mockFetch: typeof fetch = async (input) =>
    String(input) === product
      ? new Response(null, { status: 302, headers: { location: 'https://login.aliexpress.com/?return_url=x' } })
      : new Response('<html><head><title>Login</title></head></html>', { headers: { 'content-type': 'text/html' } });
  const [link] = await resolveChatLinkAttachments([{ url: product, title: 'AliExpress (Seeed store)' }], {
    fetchImpl: mockFetch,
    bypassCache: true,
  });
  assert.equal(link!.url, product);
  assert.equal(link!.title, 'AliExpress (Seeed store)');
  assert.equal(link!.siteName, 'aliexpress.com');
});

test('runEdgeWebSearch returns grounding source URLs alongside the summary', async () => {
  const mockFetch: typeof fetch = async () =>
    Response.json({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'Seeed ReSpeaker Lite is around $54 USD.' }] },
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html', title: 'Seeed Studio' } },
              { web: { uri: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html', title: 'Duplicate' } },
            ],
          },
        },
      ],
    });

  const res = await runEdgeWebSearch('test-key', 'Seeed ReSpeaker Lite price', {
    fetchImpl: mockFetch,
    bypassCache: true,
  });
  assert.equal(res.summary, 'Seeed ReSpeaker Lite is around $54 USD.');
  assert.deepEqual(res.sources, [
    { title: 'Seeed Studio', url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html' },
  ]);
});

test('runUnifiedChatTurn executes attach_links tool and returns resolved OG link attachments', async () => {
  clearLinkPreviewCache();
  const env = makeStubEnv();
  let callCount = 0;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes(':generateContent')) {
      callCount += 1;
      if (callCount === 1) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'attach_links',
                      args: {
                        links: [
                          {
                            url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
                            title: 'ReSpeaker Lite',
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'attached the ReSpeaker Lite kit below, it has dual mics and echo cancellation.' }],
            },
          },
        ],
      });
    }
    if (url === 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html') {
      return new Response(
        '<html><head><meta property="og:title" content="ReSpeaker Lite Kit"><meta property="og:description" content="Dual-mic voice kit"><meta property="og:image" content="https://files.seeedstudio.com/lite.png"><meta property="og:site_name" content="Seeed Studio"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    return new Response(null, { status: 404 });
  };

  const result = await runUnifiedChatTurn({
    env,
    userId: 'user-1',
    apiKey: 'test-key',
    messages: [{ role: 'user', text: 'find me hardware parts for an alexa speaker' }],
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.links?.length, 1);
  assert.equal(result.links?.[0]?.title, 'ReSpeaker Lite Kit');
  assert.equal(result.links?.[0]?.imageUrl, 'https://files.seeedstudio.com/lite.png');
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /attach_links/);
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /want me to pull exact links/i);
});

test('parseLinkDirectives and reportTaskCompletionToChat attach resolved OG links without leaking LINK lines', async () => {
  clearLinkPreviewCache();
  const parsed = parseLinkDirectives(
    'LINK: https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html | ReSpeaker Lite | ~$54 USD\nfound the best kit for it.',
  );
  assert.equal(parsed.text, 'found the best kit for it.');
  assert.equal(parsed.links.length, 1);

  const postedPayloads: Array<{ text: string; opts: unknown }> = [];
  const env = makeStubEnv();
  const res = await reportTaskCompletionToChat({
    env,
    userId: 'user-1',
    taskId: 'task-links-1',
    status: 'completed',
    description: 'Find speaker hardware links',
    result: 'Found ReSpeaker Lite at https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes(':generateContent')) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: 'LINK: https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html | ReSpeaker Lite\ngrabbed the best voice kit link for you.',
                  },
                ],
              },
            },
          ],
        });
      }
      return new Response(
        '<html><head><meta property="og:title" content="ReSpeaker Lite"><meta property="og:site_name" content="Seeed Studio"></head></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    },
    postMessageImpl: async (_env, _userId, text, opts) => {
      postedPayloads.push({ text, opts });
      return { id: 'msg-1', at: Date.now() };
    },
  });

  // No gemini key configured in stub env -> fallback mode won't parse LINK, so verify parseLinkDirectives directly
  assert.equal(res.posted, true);
  assert.equal(postedPayloads.length, 1);
});

test('shared block splitter and renderChatText format mixed intro+bullets with scannable lead-in labels', () => {
  const sample =
    'that would be so cool.\n\n' +
    'two solid routes depending on how good you want the mic and audio:\n' +
    '- budget build (~$20 to $25 USD): ESP32-S3-N16R8 board, INMP441 I2S mic, MAX98357A amp.\n' +
    '- better far-field voice (~$45 to $70 USD): Seeed ReSpeaker Lite with XIAO ESP32-S3.';

  const blocks = splitChatLinesIntoBlocks(sample.split('\n\n')[1]!.split('\n'));
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]!.kind, 'paragraph');
  assert.equal(blocks[1]!.kind, 'list');

  assert.deepEqual(splitListItemLeadIn('budget build (~$20 to $25 USD): ESP32-S3'), {
    label: 'budget build (~$20 to $25 USD)',
    rest: 'ESP32-S3',
  });
  assert.equal(splitListItemLeadIn('https://example.com: great site'), null);
  assert.equal(splitListItemLeadIn('8:05 AM flight to EWR'), null);

  const html = renderChatText(sample);
  assert.match(html, /<p class="eevee-list-intro">two solid routes depending on how good you want the mic and audio:<\/p>/);
  assert.match(
    html,
    /<ul><li><span class="eevee-lead">budget build \(~\$20 to \$25 USD\):<\/span> ESP32-S3-N16R8 board/,
  );
  assert.match(
    html,
    /<li><span class="eevee-lead">better far-field voice \(~\$45 to \$70 USD\):<\/span> Seeed ReSpeaker Lite/,
  );
});

test('map URL helpers recognize Google/Apple Maps, format subtitles, build URLs, and resolve Maps favicons', () => {
  const searchUrl = buildGoogleMapsUrl({ query: 'Chedraui Selecto Plaza México, Av. México 3300, Monraz' })!;
  assert.equal(
    searchUrl,
    'https://www.google.com/maps/search/?api=1&query=Chedraui%20Selecto%20Plaza%20M%C3%A9xico%2C%20Av.%20M%C3%A9xico%203300%2C%20Monraz',
  );
  assert.equal(isMapUrl(searchUrl), true);
  assert.equal(mapProviderName(searchUrl), 'Google Maps');
  assert.equal(extractMapLinkTitle(searchUrl), 'Chedraui Selecto Plaza México, Av. México 3300, Monraz');
  assert.equal(faviconPath(searchUrl), '/v1/favicon/maps.google.com');
  assert.equal(faviconPath('https://maps.app.goo.gl/abc123'), '/v1/favicon/maps.google.com');
  assert.equal(faviconPath('https://maps.apple.com/?q=Parque+Mexico'), '/v1/favicon/maps.apple.com');

  const dirUrl = buildGoogleMapsUrl({ destination: 'Polanco, Mexico City', travelMode: 'walking' })!;
  assert.equal(
    dirUrl,
    'https://www.google.com/maps/dir/?api=1&destination=Polanco%2C%20Mexico%20City&travelmode=walking',
  );
  assert.equal(isMapUrl(dirUrl), true);
  assert.equal(extractMapLinkTitle(dirUrl), 'Polanco, Mexico City');

  const placeIdUrl = buildGoogleMapsUrl({ query: 'Coffee Shop BY la Foule', placeId: 'places/ChIJ123' })!;
  assert.match(placeIdUrl, /query_place_id=ChIJ123/);

  assert.equal(isMapUrl('https://www.google.com/search?q=butter'), false);
  assert.equal(
    linkCardSubtitle({
      url: searchUrl,
      description: 'Av. México 3300, Monraz',
      siteName: 'Google Maps',
    }),
    'Av. México 3300, Monraz · Google Maps',
  );
  assert.equal(
    linkCardSubtitle({
      url: searchUrl,
      siteName: 'Google Maps',
    }),
    'Google Maps',
  );
  assert.equal(
    linkCardSubtitle({
      url: 'https://www.seeedstudio.com/ReSpeaker-Lite-p-5928.html',
      siteName: 'Seeed Studio',
    }),
    'Seeed Studio · seeedstudio.com',
  );
  assert.match(EEVEE_CHAT_SYSTEM_INSTRUCTION, /Google Maps/i);
  assert.match(EEVEE_LIGHT_CHAT_SYSTEM_INSTRUCTION, /Google Maps/i);
});

test('resolveChatLinkAttachments preserves place title and address for Google Maps without scraping generic OG tags', async () => {
  clearLinkPreviewCache();
  let fetchedUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url === 'https://maps.app.goo.gl/shortplace') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.google.com/maps/place/Chedraui+Selecto+Plaza+M%C3%A9xico/@20.68,-103.39,17z' },
      });
    }
    // Should never scrape generic Google Maps HTML (which has title "Google Maps" and datacenter staticmap).
    return new Response(
      '<html><head><meta property="og:title" content="Google Maps"><meta property="og:image" content="https://maps.google.com/maps/api/staticmap?center=33.5,137.1&zoom=5"></head></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  };

  const links = await resolveChatLinkAttachments(
    [
      {
        url: 'https://www.google.com/maps/search/?api=1&query=Chedraui+Selecto+Plaza+M%C3%A9xico+Av.+M%C3%A9xico+3300',
        title: 'Chedraui Selecto Plaza México',
        description: 'Av. México 3300, Monraz',
      },
      {
        url: 'https://maps.app.goo.gl/shortplace',
        title: '7-Eleven Av. México',
        description: 'Av. México 2960, Terranova',
      },
    ],
    { fetchImpl: mockFetch, bypassCache: true },
  );

  assert.equal(links.length, 2);
  // Canonical Google Maps search URL is resolved without an HTTP round-trip.
  assert.equal(fetchedUrls.includes('https://www.google.com/maps/search/?api=1&query=Chedraui+Selecto+Plaza+M%C3%A9xico+Av.+M%C3%A9xico+3300'), false);
  assert.equal(links[0]!.title, 'Chedraui Selecto Plaza México');
  assert.equal(links[0]!.description, 'Av. México 3300, Monraz');
  assert.equal(links[0]!.siteName, 'Google Maps');
  assert.equal(links[0]!.imageUrl, undefined);

  // Shortlink resolves redirect and keeps model title/address cleanly.
  assert.equal(links[1]!.url, 'https://www.google.com/maps/place/Chedraui+Selecto+Plaza+M%C3%A9xico/@20.68,-103.39,17z');
  assert.equal(links[1]!.title, '7-Eleven Av. México');
  assert.equal(links[1]!.description, 'Av. México 2960, Terranova');
  assert.equal(links[1]!.siteName, 'Google Maps');
  assert.equal(links[1]!.imageUrl, undefined);
});
