import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { LgTvClient, matchInstalledApp, resolveLgAppId } from '../src/lgtv/client.js';
import {
  parseArpOutput,
  parseSsdpResponse,
  parseUpnpDeviceXml,
} from '../src/lgtv/discover.js';
import { buildMagicPacket } from '../src/lgtv/wol.js';
import { HomeMcpServer } from '../src/mcp-server.js';
import { CiderClient } from '../src/music/cider.js';
import { MusicController } from '../src/music/index.js';
import { startHttpTransport } from '../src/transports/http.js';

describe('Wake-on-LAN', () => {
  it('builds a valid 102-byte magic packet', () => {
    const packet = buildMagicPacket('AA:BB:CC:DD:EE:FF');
    assert.equal(packet.length, 102);
    for (let i = 0; i < 6; i += 1) {
      assert.equal(packet[i], 0xff);
    }
    const expectedMac = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
    for (let i = 0; i < 16; i += 1) {
      assert.deepEqual(packet.subarray(6 + i * 6, 6 + (i + 1) * 6), expectedMac);
    }
  });

  it('rejects malformed MAC addresses', () => {
    assert.throws(() => buildMagicPacket('not-a-mac'), /Invalid MAC address/);
  });
});

describe('LG webOS app aliases', () => {
  it('resolves common app names and preserves raw webOS IDs', () => {
    assert.equal(resolveLgAppId('Netflix'), 'netflix');
    assert.equal(resolveLgAppId('youtube'), 'youtube.leanback.v4');
    assert.equal(resolveLgAppId('Apple Music'), 'com.apple.applemusic');
    assert.equal(resolveLgAppId('apple_music'), 'com.apple.applemusic');
    assert.equal(resolveLgAppId('com.custom.app'), 'com.custom.app');
  });

  it('fuzzy-matches installed apps when an alias differs from the TV app ID', () => {
    const installed = [
      { id: 'netflix', title: 'Netflix' },
      { id: 'com.apple.applemusic.alt', title: 'Apple Music' },
      { id: 'youtube.leanback.v4', title: 'YouTube' },
    ];
    assert.equal(matchInstalledApp('apple_music', installed)?.id, 'com.apple.applemusic.alt');
    assert.equal(matchInstalledApp('Apple Music', installed)?.id, 'com.apple.applemusic.alt');
    assert.equal(matchInstalledApp('nonexistent_app', installed), undefined);
  });

  it('reloads newly paired TV config from disk without restarting home-mcp', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'eevee-home-mcp-test-'));
    try {
      const configPath = join(tempDir, 'config.json');
      const config = loadConfig({ HOME_MCP_STATE_DIR: tempDir }, []);
      const client = new LgTvClient(config.tv);
      assert.equal(client.isConfigured(), false);

      writeFileSync(
        configPath,
        JSON.stringify({ tv: { ip: '192.168.1.77', mac: 'AA:BB:CC:DD:EE:FF', name: 'Living Room OLED' } }),
        'utf8',
      );

      assert.equal(client.isConfigured(), true);
      assert.equal(client.hasMacConfigured(), true);
      assert.equal(client.getTvName(), 'Living Room OLED');
      assert.equal(client.getStatusSummary().ip, '192.168.1.77');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('CiderClient + iTunes catalog search', () => {
  it('searches iTunes and sends play-item to Cider RPC', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (url.startsWith('https://itunes.apple.com/search')) {
        return new Response(
          JSON.stringify({
            resultCount: 1,
            results: [
              {
                trackId: 123456789,
                trackName: 'Instant Crush',
                artistName: 'Daft Punk',
                collectionName: 'Random Access Memories',
                trackViewUrl: 'https://music.apple.com/us/song/123456789',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/v1/playback/play-item')) {
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('{}', { status: 200 });
    };

    const cider = new CiderClient({
      baseUrl: 'http://127.0.0.1:10767',
      token: 'secret-token',
      fetchImpl: mockFetch,
    });

    const res = await cider.playQuery('Daft Punk Instant Crush');
    assert.equal(res.match.id, '123456789');
    assert.equal(res.match.title, 'Instant Crush');
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.method, 'POST');
    assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), {
      type: 'songs',
      id: '123456789',
    });
  });
});

describe('LG webOS discovery helpers', () => {
  it('parses SSDP, UPnP XML, and ARP output', () => {
    const ssdp = parseSsdpResponse(
      [
        'HTTP/1.1 200 OK',
        'LOCATION: http://192.168.1.245:1908/',
        'ST: urn:lge-com:service:webos-second-screen:1',
        'WAKEUP: MAC=34:e6:e6:b:75:32;Timeout=10',
        '',
      ].join('\r\n'),
      '192.168.1.245',
    );
    assert.equal(ssdp.isLikelyLg, true);
    assert.equal(ssdp.mac, '34:E6:E6:0B:75:32');

    const xml = parseUpnpDeviceXml(
      '<device><friendlyName>Bedroom TV</friendlyName><modelName>LG C3</modelName><manufacturer>LG Electronics</manufacturer><UDN>uuid:test-1</UDN></device>',
    );
    assert.equal(xml.friendlyName, 'Bedroom TV');
    assert.equal(xml.udn, 'uuid:test-1');

    assert.equal(
      parseArpOutput('? (192.168.1.245) at 34:e6:e6:b:75:32 on en0 ifscope [ethernet]', '192.168.1.245'),
      '34:E6:E6:0B:75:32',
    );
  });
});

describe('HomeMcpServer + Streamable HTTP transport', () => {
  it('handles initialize, tools/list, auth, and target routing over HTTP', async () => {
    const config = loadConfig(
      {
        LGTV_IP: '192.168.1.99',
        LGTV_MAC: 'AA:BB:CC:DD:EE:FF',
        MUSIC_BACKEND: 'cider',
        HOME_MCP_AUTH_TOKEN: 'test-bearer-123',
      },
      [],
    );

    const tvCalls: string[] = [];
    const fakeTv = Object.create(LgTvClient.prototype) as LgTvClient;
    fakeTv.getStatusSummary = () => ({
      name: 'Living Room LG',
      configured: true,
      ip: '192.168.1.99',
      macConfigured: true,
      paired: true,
    });
    fakeTv.launchApp = async (app: string) => {
      tvCalls.push(`launch:${app}`);
      return { appId: resolveLgAppId(app), response: { returnValue: true } };
    };
    fakeTv.setVolume = async (vol: number) => {
      tvCalls.push(`vol:${vol}`);
      return { returnValue: true };
    };

    const musicCalls: string[] = [];
    const fakeMusic = Object.create(MusicController.prototype) as MusicController;
    fakeMusic.getStatusSummary = async () => ({
      configuredMode: 'cider',
      activeBackend: 'cider',
      defaultTarget: 'speaker',
      ciderReachable: true,
    });
    fakeMusic.playQuery = async (query: string) => {
      musicCalls.push(`play:${query}`);
      return { backend: 'cider', target: 'speaker', playing: true, title: query };
    };

    const mcpServer = new HomeMcpServer(config, {
      tv: fakeTv,
      music: fakeMusic,
      discoverTvs: async () => [{ name: 'Living Room TV', ip: '192.168.1.99', mac: 'AA:BB:CC:DD:EE:FF' }],
    });
    const running = await startHttpTransport(mcpServer, {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-bearer-123',
    });

    try {
      // 1. Health endpoint works without auth
      const healthRes = await fetch(running.url.replace('/mcp', '/health'));
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string; authRequired: boolean };
      assert.equal(health.status, 'ok');
      assert.equal(health.authRequired, true);

      // 2. Unauthenticated POST /mcp is rejected
      const unauthRes = await fetch(running.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      assert.equal(unauthRes.status, 401);

      // 3. Authenticated initialize + tools/list
      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-bearer-123',
      };
      const initRes = await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(initRes.status, 200);
      assert.ok(initRes.headers.get('mcp-session-id'));

      const listRes = await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      const toolNames = listJson.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, ['home_status', 'play_music', 'media_control', 'tv_control']);

      // 4. Route play_music -> speaker (default)
      const speakerRes = await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'play_music', arguments: { query: 'Daft Punk' } },
        }),
      });
      assert.equal(speakerRes.status, 200);
      assert.deepEqual(musicCalls, ['play:Daft Punk']);

      // 5. Route play_music -> tv
      const tvMusicRes = await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'play_music', arguments: { query: 'Daft Punk', target: 'tv' } },
        }),
      });
      assert.equal(tvMusicRes.status, 200);
      assert.deepEqual(tvCalls, ['launch:apple_music']);

      // 6. Launch Netflix on TV
      await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'tv_control', arguments: { action: 'launch_app', app: 'netflix' } },
        }),
      });
      assert.deepEqual(tvCalls, ['launch:apple_music', 'launch:netflix']);

      // 7. Discover TVs on LAN
      const discoverRes = await fetch(running.url, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'tv_control', arguments: { action: 'discover' } },
        }),
      });
      assert.equal(discoverRes.status, 200);
      const discoverJson = (await discoverRes.json()) as {
        result: { content: Array<{ text: string }> };
      };
      const discoverPayload = JSON.parse(discoverJson.result.content[0]!.text) as {
        count: number;
        tvs: Array<{ ip: string }>;
      };
      assert.equal(discoverPayload.count, 1);
      assert.equal(discoverPayload.tvs[0]?.ip, '192.168.1.99');
    } finally {
      await running.close();
    }
  });
});
