import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildWolMagicPacket,
  DESKTOP_TV_CONTROL_TOOL,
  DesktopLgTvController,
  resolveDesktopLgAppId,
} from '../src/lgtv/control.js';

describe('DesktopLgTvController instant LAN reflex controls', () => {
  it('resolves friendly app names and builds valid 102-byte Wake-on-LAN magic packets', () => {
    assert.equal(resolveDesktopLgAppId('Netflix'), 'netflix');
    assert.equal(resolveDesktopLgAppId('YouTube'), 'youtube.leanback.v4');
    assert.equal(resolveDesktopLgAppId('Apple Music'), 'com.apple.applemusic');
    assert.equal(resolveDesktopLgAppId('Spotify'), 'spotify-beehive');
    assert.equal(resolveDesktopLgAppId('com.custom.app'), 'com.custom.app');

    const packet = buildWolMagicPacket('34:e6:e6:0b:75:32');
    assert.equal(packet.length, 102);
    assert.deepEqual(packet.subarray(0, 6), Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
    assert.deepEqual(packet.subarray(6, 12), Buffer.from([0x34, 0xe6, 0xe6, 0x0b, 0x75, 0x32]));
    assert.deepEqual(packet.subarray(96, 102), Buffer.from([0x34, 0xe6, 0xe6, 0x0b, 0x75, 0x32]));

    assert.equal(DESKTOP_TV_CONTROL_TOOL.name, 'tv_control');
  });

  it('loads paired TV config, executes reflex commands, caches apps/inputs, and sends Wake-on-LAN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eevee-desktop-lgtv-'));
    try {
      writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
          tv: { ip: '192.168.1.245', name: 'Living Room OLED', mac: '34:E6:E6:0B:75:32' },
        }),
        'utf8',
      );
      writeFileSync(
        join(dir, 'lgtv-key.json'),
        JSON.stringify({ '192.168.1.245': 'client-key-abc' }),
        'utf8',
      );

      const sentRequests: Array<{ uri: string; payload?: Record<string, unknown> }> = [];
      const wolCalls: string[] = [];

      const controller = new DesktopLgTvController({
        stateDir: dir,
        requestImpl: async (uri, payload) => {
          sentRequests.push({ uri, payload });
          if (uri === 'ssap://com.webos.applicationManager/listLaunchPoints') {
            return { launchPoints: [{ id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' }] };
          }
          if (uri === 'ssap://tv/getExternalInputList') {
            return { devices: [{ id: 'HDMI_1', label: 'Apple TV', connected: true }] };
          }
          return { returnValue: true };
        },
        sendWolImpl: async (mac) => {
          wolCalls.push(mac);
        },
      });

      assert.equal(controller.isConfigured(), true);

      // Volume, input, media, and app launch
      const vol = await controller.execute({ action: 'set_volume', volume: 28 });
      assert.equal(vol.isError, false);
      assert.equal(vol.result.volume, 28);

      const hdmi = await controller.execute({ action: 'switch_input', input: 'hdmi2' });
      assert.equal(hdmi.isError, false);
      assert.equal(hdmi.result.input, 'HDMI_2');

      const launch = await controller.execute({ action: 'launch_app', app: 'YouTube' });
      assert.equal(launch.isError, false);
      assert.equal(launch.result.appId, 'youtube.leanback.v4');

      // Wake-on-LAN power_on
      const wake = await controller.execute({ action: 'power_on' });
      assert.equal(wake.isError, false);
      assert.deepEqual(wolCalls, ['34:E6:E6:0B:75:32']);

      // Apps & inputs list caching: two calls each -> only 1 SSAP request each
      await controller.execute({ action: 'list_apps' });
      await controller.execute({ action: 'list_apps' });
      await controller.execute({ action: 'list_inputs' });
      await controller.execute({ action: 'list_inputs' });

      assert.equal(
        sentRequests.filter((r) => r.uri === 'ssap://com.webos.applicationManager/listLaunchPoints').length,
        1,
      );
      assert.equal(
        sentRequests.filter((r) => r.uri === 'ssap://tv/getExternalInputList').length,
        1,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
