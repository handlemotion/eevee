import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isPrivateLanIpv4, normalizeMacAddress } from '@eevee/shared';
import { parseArpOutput, parseSsdpResponse, parseUpnpDeviceXml } from '../src/lgtv/discover.js';
import { readLocalTvState, syncHomeMcpTvConfig } from '../src/lgtv/pair.js';
import { LocalBridgeServer } from '../src/local-bridge.js';

describe('shared LAN IP & MAC helpers', () => {
  it('accepts only valid private LAN IPv4 addresses', () => {
    assert.equal(isPrivateLanIpv4('192.168.1.245'), true);
    assert.equal(isPrivateLanIpv4('10.0.0.5'), true);
    assert.equal(isPrivateLanIpv4('172.16.4.2'), true);
    assert.equal(isPrivateLanIpv4('172.31.255.254'), true);
    assert.equal(isPrivateLanIpv4('169.254.10.20'), true);

    assert.equal(isPrivateLanIpv4('8.8.8.8'), false);
    assert.equal(isPrivateLanIpv4('172.32.0.1'), false);
    assert.equal(isPrivateLanIpv4('127.0.0.1'), false);
    assert.equal(isPrivateLanIpv4('192.168.01.1'), false);
    assert.equal(isPrivateLanIpv4('192.168.1.999'), false);
    assert.equal(isPrivateLanIpv4('not-an-ip'), false);
  });

  it('normalizes colon/hyphen/unpadded MAC addresses and rejects zero/broadcast', () => {
    assert.equal(normalizeMacAddress('34:e6:e6:b:75:32'), '34:E6:E6:0B:75:32');
    assert.equal(normalizeMacAddress('34-e6-e6-0b-75-32'), '34:E6:E6:0B:75:32');
    assert.equal(normalizeMacAddress('aa:bb:cc:dd:ee:ff'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(normalizeMacAddress('00:00:00:00:00:00'), undefined);
    assert.equal(normalizeMacAddress('FF:FF:FF:FF:FF:FF'), undefined);
    assert.equal(normalizeMacAddress('bad-mac'), undefined);
  });
});

describe('SSDP, UPnP XML, and ARP parsers', () => {
  it('parses LG second-screen SSDP response with WAKEUP MAC', () => {
    const raw = [
      'HTTP/1.1 200 OK',
      'LOCATION: http://192.168.1.245:1908/',
      'ST: urn:lge-com:service:webos-second-screen:1',
      'USN: uuid:12345678-1234-1234-1234-1234567890ab::urn:lge-com:service:webos-second-screen:1',
      'SERVER: Linux/3.10 UPnP/1.0 LGE WebOS TV LGE_DLNA_SDK/1.6.0',
      'WAKEUP: MAC=34:e6:e6:b:75:32;Timeout=10',
      '',
      '',
    ].join('\r\n');

    const parsed = parseSsdpResponse(raw, '192.168.1.245');
    assert.equal(parsed.isLikelyLg, true);
    assert.equal(parsed.location, 'http://192.168.1.245:1908/');
    assert.equal(parsed.mac, '34:E6:E6:0B:75:32');
  });

  it('detects webOS via DIAL server header and rejects non-LG router', () => {
    const dial = [
      'HTTP/1.1 200 OK',
      'LOCATION: http://192.168.1.50:1911/',
      'ST: urn:dial-multiscreen-org:service:dial:1',
      'SERVER: WebOS/4.10.0 UPnP/1.0',
      '',
    ].join('\r\n');
    assert.equal(parseSsdpResponse(dial, '192.168.1.50').isLikelyLg, true);

    const router = [
      'HTTP/1.1 200 OK',
      'LOCATION: http://192.168.1.1:5000/rootDesc.xml',
      'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      'SERVER: Linux/5.4 UPnP/1.0 MiniUPnPd/2.1',
      '',
    ].join('\r\n');
    assert.equal(parseSsdpResponse(router, '192.168.1.1').isLikelyLg, false);
  });

  it('parses UPnP device XML including entities and CDATA', () => {
    const xml = `
      <root>
        <device>
          <friendlyName><![CDATA[Living Room & Den TV]]></friendlyName>
          <modelName>OLED65C3PUA</modelName>
          <manufacturer>LG Electronics &amp; Co.</manufacturer>
          <UDN>uuid:abc-123-def</UDN>
        </device>
      </root>
    `;
    assert.deepEqual(parseUpnpDeviceXml(xml), {
      friendlyName: 'Living Room & Den TV',
      modelName: 'OLED65C3PUA',
      manufacturer: 'LG Electronics & Co.',
      udn: 'uuid:abc-123-def',
    });
  });

  it('parses macOS, Linux, and Windows ARP output safely without prefix collisions', () => {
    const macOutput = [
      '? (192.168.1.24) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]',
      '? (192.168.1.2) at 34:e6:e6:b:75:32 on en0 ifscope [ethernet]',
      '? (192.168.1.30) at (incomplete) on en0 ifscope [ethernet]',
    ].join('\n');

    assert.equal(parseArpOutput(macOutput, '192.168.1.2'), '34:E6:E6:0B:75:32');
    assert.equal(parseArpOutput(macOutput, '192.168.1.24'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(parseArpOutput(macOutput, '192.168.1.30'), undefined);

    const linuxOutput = '192.168.1.245 dev wlan0 lladdr 34:e6:e6:0b:75:32 REACHABLE';
    assert.equal(parseArpOutput(linuxOutput, '192.168.1.245'), '34:E6:E6:0B:75:32');

    const windowsOutput = '  192.168.1.245         34-e6-e6-0b-75-32     dynamic';
    assert.equal(parseArpOutput(windowsOutput, '192.168.1.245'), '34:E6:E6:0B:75:32');
  });
});

describe('LocalBridgeServer', () => {
  it('enforces Origin CORS + PNA headers, coalesces scans, validates pair IP, and merges home-mcp config', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'eevee-lgtv-test-'));
    let scanCalls = 0;
    const discoveredBatches: number[] = [];

    writeFileSync(
      join(tempDir, 'config.json'),
      JSON.stringify({
        music: { backend: 'cider', ciderUrl: 'http://127.0.0.1:10767' },
        tv: { broadcastAddress: '192.168.1.255' },
      }),
      'utf8',
    );

    const bridge = new LocalBridgeServer({
      ports: [0],
      getAllowedOrigins: () => new Set(['https://eevee.work']),
      getDeviceId: () => 'dev-123',
      scanTvs: async () => {
        scanCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return [{ name: 'Living Room TV', ip: '192.168.1.245', mac: '34:E6:E6:0B:75:32' }];
      },
      pairTv: async (input) => ({
        ok: true,
        ip: input.ip,
        name: input.name || 'Living Room TV',
        mac: input.mac || '34:E6:E6:0B:75:32',
        paired: true,
      }),
      syncTvConfig: (input) => syncHomeMcpTvConfig(input, tempDir),
      onTvsDiscovered: (tvs) => discoveredBatches.push(tvs.length),
    });

    try {
      const port = await bridge.start();
      assert.ok(port && port > 0);
      const base = `http://127.0.0.1:${port}`;

      // Preflight from allowed origin
      const preflight = await fetch(`${base}/tvs/scan`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://eevee.work' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://eevee.work');
      assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

      // Blocked origin gets 403 without ACAO
      const blocked = await fetch(`${base}/health`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.headers.get('access-control-allow-origin'), null);

      // Health check
      const healthRes = await fetch(`${base}/health`, {
        headers: { Origin: 'https://eevee.work' },
      });
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        ok: true,
        app: 'eevee-desktop',
        deviceId: 'dev-123',
        port,
      });

      // Concurrent scan coalescing
      const [s1, s2] = await Promise.all([
        fetch(`${base}/tvs/scan`, {
          method: 'POST',
          headers: { Origin: 'https://eevee.work', 'content-type': 'application/json' },
          body: '{}',
        }),
        fetch(`${base}/tvs/scan`, {
          method: 'POST',
          headers: { Origin: 'https://eevee.work', 'content-type': 'application/json' },
          body: '{}',
        }),
      ]);
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);
      assert.equal(scanCalls, 1);
      assert.equal(discoveredBatches.length, 2);

      // Pair rejects public IP
      const badPair = await fetch(`${base}/tvs/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ip: '8.8.8.8' }),
      });
      assert.equal(badPair.status, 400);

      // Pair succeeds for private LAN IP
      const okPair = await fetch(`${base}/tvs/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ip: '192.168.1.245', name: 'OLED C3' }),
      });
      assert.equal(okPair.status, 200);
      const pairedJson = (await okPair.json()) as { paired: boolean; mac: string };
      assert.equal(pairedJson.paired, true);
      assert.equal(pairedJson.mac, '34:E6:E6:0B:75:32');

      // Sync config merges without clobbering existing music/tv fields
      const syncRes = await fetch(`${base}/tvs/sync-config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ip: '192.168.1.245',
          name: 'OLED C3',
          mac: '34-e6-e6-b-75-32',
        }),
      });
      assert.equal(syncRes.status, 200);
      const disk = JSON.parse(readFileSync(join(tempDir, 'config.json'), 'utf8')) as {
        music: { backend: string; ciderUrl: string };
        tv: { broadcastAddress: string; ip: string; name: string; mac: string };
      };
      assert.deepEqual(disk.music, { backend: 'cider', ciderUrl: 'http://127.0.0.1:10767' });
      assert.deepEqual(disk.tv, {
        broadcastAddress: '192.168.1.255',
        ip: '192.168.1.245',
        name: 'OLED C3',
        mac: '34:E6:E6:0B:75:32',
      });
    } finally {
      await bridge.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exposes live TV status on /health, dispatches /tvs/control, and syncs clientKey locally', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'eevee-lgtv-ctrl-'));
    const pairedCallbacks: string[] = [];
    const controlCalls: Array<Record<string, unknown>> = [];

    syncHomeMcpTvConfig(
      {
        ip: '192.168.1.245',
        name: 'Living Room OLED',
        mac: '34:E6:E6:0B:75:32',
        clientKey: 'synced-key-999',
      },
      tempDir,
    );
    const localState = readLocalTvState(tempDir);
    assert.equal(localState.ip, '192.168.1.245');
    assert.equal(localState.clientKey, 'synced-key-999');

    const bridge = new LocalBridgeServer({
      ports: [0],
      getAllowedOrigins: () => new Set(['https://eevee.work']),
      getDeviceId: () => 'dev-win-1',
      getTvStatus: () => ({
        configured: true,
        paired: true,
        ip: '192.168.1.245',
        name: 'Living Room OLED',
        macConfigured: true,
      }),
      pairTv: async (input) => ({
        ok: true,
        ip: input.ip,
        name: input.name || 'Living Room OLED',
        mac: '34:E6:E6:0B:75:32',
        clientKey: 'fresh-key-123',
        paired: true,
      }),
      controlTv: async (args) => {
        controlCalls.push(args);
        return { isError: false, result: { action: args.action, tv: 'Living Room OLED' } };
      },
      onTvPaired: (res) => {
        if (res.clientKey) pairedCallbacks.push(res.clientKey);
      },
    });

    try {
      const port = await bridge.start();
      assert.ok(port && port > 0);
      const base = `http://127.0.0.1:${port}`;

      const healthRes = await fetch(`${base}/health`, {
        headers: { Origin: 'https://eevee.work' },
      });
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; tv?: { paired: boolean; ip: string } };
      assert.equal(health.ok, true);
      assert.equal(health.tv?.paired, true);
      assert.equal(health.tv?.ip, '192.168.1.245');

      const pairRes = await fetch(`${base}/tvs/pair`, {
        method: 'POST',
        headers: { Origin: 'https://eevee.work', 'content-type': 'application/json' },
        body: JSON.stringify({ ip: '192.168.1.245', name: 'Living Room OLED' }),
      });
      assert.equal(pairRes.status, 200);
      assert.deepEqual(pairedCallbacks, ['fresh-key-123']);

      const ctrlRes = await fetch(`${base}/tvs/control`, {
        method: 'POST',
        headers: { Origin: 'https://eevee.work', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'launch_app', app: 'youtube' }),
      });
      assert.equal(ctrlRes.status, 200);
      const ctrlJson = (await ctrlRes.json()) as { ok: boolean; action: string };
      assert.equal(ctrlJson.ok, true);
      assert.equal(ctrlJson.action, 'launch_app');
      assert.equal(controlCalls.length, 1);
    } finally {
      await bridge.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
